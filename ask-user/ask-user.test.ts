import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import askUserExtension, { askUserExecute, type AskUserParams, type AskUserToolResult } from "./ask-user.js";

interface UICall {
  method: "select" | "input" | "editor" | "custom";
  args: unknown[];
}

/** Raw key sequences SelectList matches through pi-tui's default bindings. */
const KEY = { up: "\u001b[A", down: "\u001b[B", enter: "\r", esc: "\u001b" } as const;

interface DialogComponent {
  render(width: number): readonly string[];
  handleInput?(data: string): void;
  dispose?(): void;
}

/** A `ctx.ui.custom` dialog the fake host mounted, driven like a terminal would. */
interface MountedDialog {
  component: DialogComponent;
  /** Rows the dialog paints right now, trailing padding removed. */
  rows(width?: number): string[];
  /** The SelectList rows: the dialog paints a title above them and a hint below. */
  list(width?: number): string[];
  /** The highlighted row without pi-tui's `→ ` prefix. */
  highlighted(width?: number): string | undefined;
  press(...keys: string[]): void;
}

/** Identity theme: painted rows stay plain text, so assertions can read them. */
const plainTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

type ReplyOrQueue<T> = T | T[];

function shiftReply<T>(source: ReplyOrQueue<T> | undefined): T | undefined {
  if (Array.isArray(source)) {
    return source.shift();
  }
  return source;
}

/**
 * Dialog-capable ctx fake: records every ctx.ui call and answers them from
 * `replies` (either a single value or a FIFO queue per method).
 */
function ctxWithRecorder(
  replies: {
    select?: ReplyOrQueue<string | undefined>;
    input?: ReplyOrQueue<string | undefined>;
    editor?: ReplyOrQueue<string | undefined>;
  },
  overrides: Partial<ExtensionContext> = {},
): { ctx: ExtensionContext; calls: UICall[]; working: boolean[]; dialogs: MountedDialog[]; signals: (AbortSignal | undefined)[] } {
  const calls: UICall[] = [];
  const working: boolean[] = [];
  const dialogs: MountedDialog[] = [];
  // What each dialog call received as its abort signal: a regression that stops forwarding it
  // would otherwise pass every ordinary test.
  const signals: (AbortSignal | undefined)[] = [];
  const selectQueue = Array.isArray(replies.select) ? [...replies.select] : replies.select;
  const inputQueue = Array.isArray(replies.input) ? [...replies.input] : replies.input;
  const editorQueue = Array.isArray(replies.editor) ? [...replies.editor] : replies.editor;

  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      async select(title: string, options: string[], options2?: { signal?: AbortSignal }) {
        calls.push({ method: "select", args: [title, options] });
        signals.push(options2?.signal);
        return shiftReply(selectQueue);
      },
      async input(title: string, placeholder?: string, options2?: { signal?: AbortSignal }) {
        calls.push({ method: "input", args: [title, placeholder] });
        signals.push(options2?.signal);
        return shiftReply(inputQueue);
      },
      // The host editor has no signal parameter, so there is nothing to forward here.
      async editor(title: string, prefill?: string) {
        calls.push({
          method: "editor",
          args: prefill !== undefined ? [title, prefill] : [title],
        });
        signals.push(undefined);
        return shiftReply(editorQueue);
      },
      setWorkingVisible(visible: boolean) {
        working.push(visible);
      },
      // Mirrors the host: the factory's component owns its own state, `done`
      // settles the dialog (idempotently) and disposes it.
      async custom(
        factory: (
          tui: unknown,
          theme: unknown,
          keybindings: unknown,
          done: (value: unknown) => void,
        ) => DialogComponent | Promise<DialogComponent>,
        options?: { blocked?: { kind: string; message: string } },
      ) {
        calls.push({ method: "custom", args: [options] });
        let settle!: (value: unknown) => void;
        const settled = new Promise<unknown>((resolve) => {
          settle = resolve;
        });
        let component: DialogComponent | undefined;
        let finished = false;
        const done = (value: unknown) => {
          if (finished) return;
          finished = true;
          component?.dispose?.();
          settle(value);
        };
        component = await factory({ requestRender() {} }, plainTheme, {}, done);
        const dialog: MountedDialog = {
          component,
          rows: (width = 80) => component!.render(width).map((line) => line.trimEnd()),
          // SelectList paints every row behind a two-column marker ("→ " / "  ").
          list: (width = 80) => dialog.rows(width).slice(1, -1).map((line) => line.slice(2)),
          highlighted: (width = 80) =>
            dialog.rows(width).find((line) => line.startsWith("→ "))?.slice(2),
          press: (...keys: string[]) => {
            for (const key of keys) component!.handleInput?.(key);
          },
        };
        dialogs.push(dialog);
        return settled;
      },
    },
    ...overrides,
  } as unknown as ExtensionContext;
  return { ctx, calls, working, dialogs, signals };
}

const flushTicks = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Waits for the Nth mounted dialog; the tool opens the next one asynchronously. */
async function untilDialogs(dialogs: MountedDialog[], count: number): Promise<MountedDialog> {
  for (let tick = 0; tick < 20 && dialogs.length < count; tick++) await flushTicks();
  const dialog = dialogs[count - 1];
  if (!dialog) throw new Error(`dialog ${count} was never mounted (got ${dialogs.length})`);
  return dialog;
}

/** Walks the highlight to `row` the way a user would, then presses Enter on it. */
function activate(dialog: MountedDialog, row: string): void {
  const rows = dialog.list();
  if (!rows.includes(row)) throw new Error(`no row ${JSON.stringify(row)} in ${JSON.stringify(rows)}`);
  for (let step = 0; step < rows.length && dialog.highlighted() !== row; step++) {
    dialog.press(KEY.down);
  }
  if (dialog.highlighted() !== row) throw new Error(`highlight never reached ${JSON.stringify(row)}`);
  dialog.press(KEY.enter);
}

type RegisteredTool = ToolDefinition & {
  execute: (
    id: string,
    params: unknown,
    s: AbortSignal,
    u: unknown,
    ctx: ExtensionContext,
  ) => Promise<unknown>;
};

/** Loads the extension against a fake host and hands back whatever it registered. */
function registeredTool(): RegisteredTool | undefined {
  let tool: RegisteredTool | undefined;
  const pi = {
    registerTool(t: unknown) {
      tool = t as never;
    },
  } as unknown as ExtensionAPI;
  askUserExtension(pi);
  return tool;
}

function harness(): RegisteredTool {
  const tool = registeredTool();
  if (!tool) throw new Error("ask_user tool was not registered");
  return tool;
}

// The suite itself can run inside a subagent child, where the extension must not
// register; pin the variable so every test states the session it exercises.
beforeEach(() => {
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});


function answeredText(...pairs: [string, string[]][]): string {
  const formatted = pairs
    .map(([question, answers]) => `"${question}"="${answers.length ? answers.join(", ") : "Unanswered"}"`)
    .join(", ");
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`;
}

describe("abort signal forwarding", () => {
  it("passes the run's abort signal to every dialog it opens", async () => {
    const { ctx, signals } = ctxWithRecorder({ select: ["A", "B"] });
    const controller = new AbortController();

    await askUserExecute(
      {
        questions: [
          { question: "Pick?", options: [{ label: "A" }, { label: "B" }] },
          { question: "Pick again?", options: [{ label: "A" }, { label: "B" }] },
        ],
      },
      ctx,
      controller.signal,
    );

    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(controller.signal);
    expect(signals[1]).toBe(controller.signal);
  });
});

describe("registration", () => {
  it("registers ask_user with a plain JSON schema for questions[] (no runtime TypeBox symbols)", () => {
    const tool = harness();
    expect(tool.name).toBe("ask_user");
    const parameters = tool.parameters as {
      required?: string[];
      properties?: {
        questions?: {
          items?: { properties?: Record<string, unknown>; required?: string[] };
        };
      };
    };
    expect(Object.getOwnPropertySymbols(parameters)).toHaveLength(0);
    expect(parameters.required).toEqual(["questions"]);
    const itemProps = parameters.properties?.questions?.items?.properties ?? {};
    expect(Object.keys(itemProps)).toEqual(["question", "options", "multiple"]);
    expect(parameters.properties?.questions?.items?.required).toEqual(["question", "options"]);
  });

  it("declares strict JSON-schema sampling like Pi's built-in tools", () => {
    const tool = harness();
    // Without this declaration the model's argument text is unconstrained, and a
    // single stray character after the object surfaces as a broken tool call
    // ("Invalid arguments: ... after JSON at position N"). `prefer` keeps the
    // tool available on providers without strict mode.
    expect(tool.constrainedSampling).toEqual({ type: "json_schema", strict: "prefer" });
  });

  it("keeps the schema convertible to the strict subset (so `prefer` can engage)", () => {
    // Strict mode requires every property in `required` and rejects unknown
    // keys. The hand-written schema must stay inside that subset or the
    // declaration silently degrades to non-strict on every provider.
    const parameters = harness().parameters as {
      additionalProperties?: unknown;
      properties?: Record<string, unknown>;
    };
    expect(parameters.additionalProperties).toBeUndefined();
    expect(Object.keys(parameters.properties ?? {})).toEqual(["questions"]);
    const items = (
      parameters.properties as {
        questions: { items: { required?: string[]; additionalProperties?: unknown } };
      }
    ).questions.items;
    expect(items.required).toEqual(["question", "options"]);
    expect(items.additionalProperties).toBeUndefined();
  });

  it("rejects the legacy single-question shape instead of rewriting it", async () => {
    const tool = harness();
    const legacy = { question: "Runner?", options: [{ label: "vitest" }, { label: "jest" }] };
    expect(tool.prepareArguments).toBeUndefined();
    expect(() => validateToolArguments(tool, {
      type: "toolCall", id: "call", name: tool.name,
      arguments: legacy as ToolCall["arguments"],
    })).toThrow();
    const { ctx, calls } = ctxWithRecorder({ select: "vitest" });
    const result = await tool.execute("call", legacy, new AbortController().signal, () => {}, ctx) as AskUserToolResult;
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses a parameter the schema does not declare, at every level", async () => {
    const tool = harness();
    const { ctx, calls } = ctxWithRecorder({ select: "vitest" });
    const run = (params: unknown) =>
      tool.execute("call", params, new AbortController().signal, () => {}, ctx) as Promise<AskUserToolResult>;
    const valid = { questions: [{ question: "Runner?", options: [{ label: "vitest" }, { label: "jest" }] }] };

    for (const params of [
      { ...valid, worktree: true },
      { questions: [{ ...valid.questions[0], worktree: true }] },
      { questions: [{ question: "Runner?", options: [{ label: "vitest", worktree: true }, { label: "jest" }] }] },
    ]) {
      const result = await run(params);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("worktree");
    }
    // The refusal happens before any dialog opens.
    expect(calls).toEqual([]);

    // The same call without the invented parameter reaches the dialog.
    expect((await run(valid)).isError).toBeFalsy();
    expect(calls.length).toBeGreaterThan(0);
  });

  it("requires 1+ questions with 2+ options each, and no upper bound", () => {
    const tool = harness();
    const validate = (questions: unknown) => () => validateToolArguments(tool, {
      type: "toolCall", id: "call", name: tool.name,
      arguments: { questions } as ToolCall["arguments"],
    });
    expect(validate([])).toThrow();
    expect(validate([{ question: "Q?", options: [{ label: "A" }] }])).toThrow();
    expect(validate([{ question: "Q?", options: Array.from({ length: 9 }, (_, i) => ({ label: `o${i}` })) }])).toThrow();
    expect(validate(Array.from({ length: 5 }, () => ({
      question: "Q?", options: [{ label: "A" }, { label: "B" }],
    })))).not.toThrow();
  });

  it("executes sequentially so one dialog cannot restore the spinner for another", () => {
    expect(harness().executionMode).toBe("sequential");
  });

  it("forwards the tool abort signal to an RPC dialog", async () => {
    const tool = harness();
    const { ctx } = ctxWithRecorder({}, { mode: "rpc" });
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    let resolveDialog: ((value: string | undefined) => void) | undefined;
    ctx.ui.select = (_title, _rows, opts) => {
      observedSignal = opts?.signal;
      return new Promise<string | undefined>((resolve) => {
        resolveDialog = resolve;
        opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
      });
    };
    const pending = tool.execute(
      "call",
      { questions: [{ question: "Runner?", options: [{ label: "vitest" }, { label: "jest" }] }] },
      controller.signal,
      () => {},
      ctx,
    );
    await flushTicks();

    try {
      controller.abort();
      await flushTicks();
      expect(observedSignal).toBe(controller.signal);
      const result = (await pending) as { content: { text: string }[] };
      expect(result.content[0]!.text).toContain("dismissed");
    } finally {
      resolveDialog?.(undefined);
      await pending;
    }
  });

  it("states the contract and when not to use it, and ships no prompt guidance", () => {
    const tool = harness();
    const description = String(tool.description);
    expect(description).toContain("the user can also type their own answer");
    expect(description).toContain("several independent questions in one call");
    expect(description).toContain("at least two concrete options");
    expect(description).toContain("in one line what choosing it means");
    expect(description).toContain("Do not use it for");
    // No numeric range in the description: it reads as a clamp and invites option-count
    // arithmetic instead of "give the user real choices". The schema carries the bound.
    expect(description).not.toMatch(/\d+-\d+/);
    // codemode inlines this text into its own tool catalog (README), so it keeps a bound.
    // The old exact-string assertion pinned the whole 147-character text; this pins an
    // order-of-magnitude regression guard instead of a target — the current text is ~550.
    expect(description.length).toBeLessThan(700);
    expect(tool.promptSnippet).toBeUndefined();
    expect(tool.promptGuidelines).toBeUndefined();
  });
});

describe("askUserExecute — single-select option questions", () => {
  const params: AskUserParams = {
    questions: [
      {
        question: "Which test runner?",
        options: [
          { label: "vitest", description: "repo default" },
          { label: "jest" },
        ],
      },
    ],
  };

  it("composes label — description rows plus the Other row, maps back to the bare label", async () => {
    const { ctx, calls } = ctxWithRecorder({ select: "vitest — repo default" });
    const result = (await askUserExecute(params, ctx)) as { content: { text: string }[] };
    expect(calls).toHaveLength(1);
    const [title, options] = calls[0]!.args as [string, string[]];
    expect(title).toBe("Which test runner?");
    expect(options).toEqual(["vitest — repo default", "jest", "Other (type your answer)"]);
    expect(result.content[0]!.text).toBe(answeredText(["Which test runner?", ["vitest"]]));
  });

  it("appends the Other row after every option, however many there are", async () => {
    const options = Array.from({ length: 8 }, (_, i) => ({ label: `option ${i + 1}` }));
    const { ctx, calls } = ctxWithRecorder({ select: "option 8" });
    const result = (await askUserExecute({ questions: [{ question: "Pick?", options }] }, ctx)) as {
      content: { text: string }[];
    };
    const rows = calls[0]!.args[1] as string[];
    expect(rows).toEqual([...options.map((o) => o.label), "Other (type your answer)"]);
    expect(result.content[0]!.text).toBe(answeredText(["Pick?", ["option 8"]]));
  });

  it("keeps the Other row directly below the options when a Back row follows it", async () => {
    const { ctx, calls } = ctxWithRecorder({ select: ["A", "← Back to previous question", "A"] });
    await askUserExecute(
      {
        questions: [
          { question: "First?", options: [{ label: "A" }, { label: "B" }] },
          { question: "Second?", options: [{ label: "C" }, { label: "D" }] },
        ],
      },
      ctx,
    );
    expect(calls[1]!.args[1]).toEqual([
      "C",
      "D",
      "Other (type your answer)",
      "← Back to previous question",
    ]);
  });

  it("routes the Other row to the freeform path", async () => {
    const { ctx, calls } = ctxWithRecorder({
      select: "Other (type your answer)",
      editor: "mocha",
    });
    const result = (await askUserExecute(params, ctx)) as { content: { text: string }[] };
    expect(calls.map((c) => c.method)).toEqual(["select", "editor"]);
    expect(result.content[0]!.text).toBe(answeredText(["Which test runner?", ["mocha"]]));
  });

  it.each(["tui", "rpc"] as const)("returns to the options when %s Other input is cancelled", async (mode) => {
    const { ctx, calls } = ctxWithRecorder({
      select: ["Other (type your answer)", "vitest — repo default"],
      ...(mode === "tui" ? { editor: undefined } : { input: undefined }),
    }, { mode });
    const result = await askUserExecute(params, ctx);
    expect(calls.map((call) => call.method)).toEqual(["select", mode === "tui" ? "editor" : "input", "select"]);
    expect(calls[2]!.args).toEqual(calls[0]!.args);
    expect(result.content[0]!.text).toBe(answeredText(["Which test runner?", ["vitest"]]));
  });

  it("does not reopen the options when abort cancels Other input", async () => {
    const { ctx, calls } = ctxWithRecorder({ select: ["Other (type your answer)", "vitest"] });
    const controller = new AbortController();
    ctx.ui.editor = async () => {
      controller.abort();
      return undefined;
    };
    const result = await askUserExecute(params, ctx, controller.signal);
    expect(result.content[0]!.text).toContain("dismissed");
    expect(calls.map((call) => call.method)).toEqual(["select"]);
  });

  it("returns the fixed dismiss text when the dialog is cancelled", async () => {
    const { ctx } = ctxWithRecorder({ select: undefined });
    const result = (await askUserExecute(params, ctx)) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(result.content[0]!.text).toContain("dismissed");
    expect(result.isError).toBeUndefined();
  });
});

describe("askUserExecute — multi-select questions (multiple: true)", () => {
  const multiParams: AskUserParams = {
    questions: [
      {
        question: "Which targets?",
        multiple: true,
        options: [
          { label: "ESM", description: "modern Node" },
          { label: "CJS", description: "legacy Node" },
          { label: "Browser" },
        ],
      },
    ],
  };

  it("keeps the highlight on the option the user just toggled", async () => {
    const { ctx, dialogs } = ctxWithRecorder({});
    const pending = askUserExecute(multiParams, ctx);
    await flushTicks();
    expect(dialogs).toHaveLength(1);
    const dialog = dialogs[0]!;

    // Move to the third option and toggle it. The highlight has to stay on that
    // option: the host's selector restarts at the first row every time it is
    // reopened, so a checklist rebuilt per toggle threw the cursor away.
    dialog.press(KEY.down, KEY.down, KEY.enter);
    expect(dialog.highlighted()).toBe("[✓] Browser");

    // Enter only toggles; the whole set is submitted from the Done row.
    dialog.press(KEY.down, KEY.down, KEY.enter);
    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", ["Browser"]]));
  });

  it("reports the checklist as blocked on the user's answer", async () => {
    const { ctx, calls, dialogs } = ctxWithRecorder({});
    const pending = askUserExecute(multiParams, ctx);
    const dialog = await untilDialogs(dialogs, 1);

    // The host's built-in selector reports this for every dialog it opens; a
    // custom component only gets it when the extension asks.
    expect(calls[0]).toEqual({
      method: "custom",
      args: [{ blocked: { kind: "question", message: "Which targets? (select all that apply)" } }],
    });

    dialog.press(KEY.esc);
    await pending;
  });

  it("toggles multiple options, always offers Done, and returns ordered labels", async () => {
    const { ctx, dialogs } = ctxWithRecorder({});
    const pending = askUserExecute(multiParams, ctx);
    const dialog = await untilDialogs(dialogs, 1);

    // Initial render already offers Done: 0 selected means Unanswered.
    expect(dialog.list()).toEqual([
      "[ ] ESM — modern Node",
      "[ ] CJS — legacy Node",
      "[ ] Browser",
      "[ ] Other (type your answer)",
      "✓ Done (0 selected)",
    ]);

    // After selecting Browser, Done (1 selected) appears, in the same dialog.
    activate(dialog, "[ ] Browser");
    expect(dialog.list()).toEqual([
      "[ ] ESM — modern Node",
      "[ ] CJS — legacy Node",
      "[✓] Browser",
      "[ ] Other (type your answer)",
      "✓ Done (1 selected)",
    ]);

    activate(dialog, "[✓] Browser"); // uncheck Browser
    activate(dialog, "[ ] ESM — modern Node");
    activate(dialog, "[ ] CJS — legacy Node");
    activate(dialog, "✓ Done (2 selected)");

    // Preserves option definition order (ESM, CJS)
    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", ["ESM", "CJS"]]));
  });

  it("dismisses the whole checklist on Esc", async () => {
    const { ctx, dialogs, working } = ctxWithRecorder({});
    const pending = askUserExecute(multiParams, ctx);
    const dialog = await untilDialogs(dialogs, 1);
    dialog.press(KEY.down, KEY.enter);
    dialog.press(KEY.esc);

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toContain("dismissed");
    expect(working).toEqual([false, true]);
  });

  it("reopens the checklist on the Other row after the editor closes", async () => {
    const { ctx, dialogs } = ctxWithRecorder({ editor: "Deno" });
    const pending = askUserExecute(multiParams, ctx);

    const first = await untilDialogs(dialogs, 1);
    activate(first, "[ ] Other (type your answer)");
    const second = await untilDialogs(dialogs, 2);
    expect(second.highlighted()).toBe("[✓] Other: Deno");
    activate(second, "✓ Done (1 selected)");

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", ["Deno"]]));
  });

  it("merges custom Other text into the multi-select checklist and allows unchecking it", async () => {
    const { ctx, calls, dialogs } = ctxWithRecorder({ editor: ["Deno", "Bun"] });
    const pending = askUserExecute(multiParams, ctx);

    const first = await untilDialogs(dialogs, 1);
    activate(first, "[ ] ESM — modern Node");
    activate(first, "[ ] Other (type your answer)"); // leaves the dialog for the editor

    const second = await untilDialogs(dialogs, 2);
    expect(second.list()).toContain("[✓] Other: Deno");
    activate(second, "[✓] Other: Deno"); // uncheck custom answer, in place
    expect(second.list()).toContain("[ ] Other: Deno");

    activate(second, "[ ] Other: Deno"); // re-open Other and enter Bun
    const third = await untilDialogs(dialogs, 3);
    expect(third.list()).toContain("[✓] Other: Bun");
    activate(third, "✓ Done (2 selected)");

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", ["ESM", "Bun"]]));
    // Second editor call receives "Deno" as prefill
    const editorCalls = calls.filter((c) => c.method === "editor");
    expect(editorCalls[0]!.args).toEqual(["Which targets? (select all that apply)"]);
    expect(editorCalls[1]!.args).toEqual(["Which targets? (select all that apply)", "Deno"]);
  });



  it("preserves picked options and a saved custom draft when Other input is cancelled", async () => {
    const { ctx, calls, dialogs } = ctxWithRecorder({ editor: ["Deno", undefined] });
    const pending = askUserExecute(multiParams, ctx);

    const first = await untilDialogs(dialogs, 1);
    activate(first, "[ ] ESM — modern Node");
    activate(first, "[ ] Other (type your answer)");

    const second = await untilDialogs(dialogs, 2);
    activate(second, "[✓] Other: Deno"); // uncheck it, keeping the draft
    activate(second, "[ ] Other: Deno"); // reopen the editor, then cancel

    const third = await untilDialogs(dialogs, 3);
    // The editor round trip left the highlight on the row the user was on.
    expect(third.highlighted()).toBe("[ ] Other: Deno");
    const rows = third.list();
    expect(rows).toContain("[✓] ESM — modern Node");
    expect(rows).toContain("[ ] Other: Deno");
    expect(rows).toContain("✓ Done (1 selected)");
    activate(third, "✓ Done (1 selected)");

    const result = (await pending) as { content: { text: string }[] };
    expect(calls.filter((call) => call.method === "editor")[1]!.args)
      .toEqual(["Which targets? (select all that apply)", "Deno"]);
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", ["ESM"]]));
  });

  it("does not reopen the checklist when abort cancels Other input", async () => {
    const { ctx, calls, dialogs } = ctxWithRecorder({});
    const controller = new AbortController();
    let editorOpened = false;
    ctx.ui.editor = async () => {
      editorOpened = true;
      controller.abort();
      return undefined;
    };
    const pending = askUserExecute(multiParams, ctx, controller.signal);
    const dialog = await untilDialogs(dialogs, 1);
    activate(dialog, "[ ] Other (type your answer)");

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toContain("dismissed");
    expect(editorOpened).toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["custom"]);
    expect(dialogs).toHaveLength(1);
  });

  it("keeps answers given before a back-and-dismiss", async () => {
    // Backing up to an earlier question and dismissing there must not erase what was already
    // answered: the cursor is not the answer count.
    const { ctx } = ctxWithRecorder({
      select: ["A", "B", "← Back to previous question", "← Back to previous question", undefined],
    });

    const result = (await askUserExecute(
      {
        questions: [
          { question: "First?", options: [{ label: "A" }, { label: "B" }] },
          { question: "Second?", options: [{ label: "A" }, { label: "B" }] },
          { question: "Third?", options: [{ label: "A" }, { label: "B" }] },
        ],
      },
      ctx,
    )) as { content: { text: string }[] };

    expect(result.content[0]!.text).toBe(
      'User has answered your questions: "First?"="A", "Second?"="B". ' +
        "The user dismissed the remaining questions without answering.",
    );
  });

  it("does not duplicate a custom answer that equals an option label after going back", async () => {
    const { ctx, dialogs } = ctxWithRecorder({
      select: ["← Back to previous question", "Yes"],
      editor: "ESM",
    });
    const pending = askUserExecute(
      {
        questions: [
          { question: "Which targets?", multiple: true, options: [{ label: "ESM" }, { label: "CJS" }] },
          { question: "Publish?", options: [{ label: "Yes" }, { label: "No" }] },
        ],
      },
      ctx,
    );

    const first = await untilDialogs(dialogs, 1);
    activate(first, "[ ] Other (type your answer)");
    const second = await untilDialogs(dialogs, 2);
    activate(second, "✓ Done (1 selected)");

    // Q2 sends the user back to Q1: the answer that matches an option label
    // now lives on that option, so submitting again cannot duplicate it.
    const third = await untilDialogs(dialogs, 3);
    expect(third.list()).toContain("[✓] ESM");
    expect(third.list()).not.toContain("[✓] Other: ESM");
    activate(third, "✓ Done (1 selected)");

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(
      answeredText(["Which targets?", ["ESM"]], ["Publish?", ["Yes"]]),
    );
  });
  it("keeps custom text when returning to a submitted multi-select", async () => {
    const { ctx, dialogs } = ctxWithRecorder({
      select: ["← Back to previous question", "Yes"],
      editor: "Deno",
    });
    const pending = askUserExecute({ questions: [
      { question: "Targets?", multiple: true, options: [{ label: "ESM" }, { label: "CJS" }] },
      { question: "Publish?", options: [{ label: "Yes" }, { label: "No" }] },
    ] }, ctx);

    const first = await untilDialogs(dialogs, 1);
    activate(first, "[ ] Other (type your answer)");
    const second = await untilDialogs(dialogs, 2);
    activate(second, "✓ Done (1 selected)");

    const third = await untilDialogs(dialogs, 3);
    expect(third.list()).toContain("[✓] Other: Deno");
    activate(third, "✓ Done (1 selected)");

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Targets?", ["Deno"]], ["Publish?", ["Yes"]]));
  });

  it("keeps unsubmitted picks and custom text when going back to an earlier question", async () => {
    const { ctx, dialogs } = ctxWithRecorder({ select: ["Node", "Bun"], editor: "Deno" });
    const pending = askUserExecute({ questions: [
      { question: "Runtime?", options: [{ label: "Node" }, { label: "Bun" }] },
      { question: "Targets?", multiple: true, options: [{ label: "ESM" }, { label: "CJS" }] },
    ] }, ctx);

    const first = await untilDialogs(dialogs, 1);
    activate(first, "[ ] ESM");
    activate(first, "[ ] Other (type your answer)");
    const second = await untilDialogs(dialogs, 2);
    activate(second, "← Back to previous question"); // to Q1; the picks stay on Q2

    const third = await untilDialogs(dialogs, 3);
    const rows = third.list();
    expect(rows).toContain("[✓] ESM");
    expect(rows).toContain("[✓] Other: Deno");
    activate(third, "✓ Done (2 selected)");

    const result = (await pending) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Runtime?", ["Bun"]], ["Targets?", ["ESM", "Deno"]]));
  });

  it("keeps the selector loop for modes without custom UI", async () => {
    const { ctx, calls } = ctxWithRecorder(
      { select: ["[ ] Browser", "✓ Done (1 selected)"] },
      { mode: "rpc" },
    );
    const result = (await askUserExecute(multiParams, ctx)) as { content: { text: string }[] };
    // One selector dialog per rendered checklist: no custom UI to repaint.
    expect(calls.map((call) => call.method)).toEqual(["select", "select"]);
    expect((calls[1]!.args as [string, string[]])[1]).toContain("[✓] Browser");
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", ["Browser"]]));
  });

  it("lets RPC submit an empty multi-select as Unanswered", async () => {
    const { ctx } = ctxWithRecorder({ select: "✓ Done (0 selected)" }, { mode: "rpc" });
    const result = (await askUserExecute(multiParams, ctx)) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Which targets?", []]));
  });
});

describe("askUserExecute — batch questions and back-navigation", () => {
  const batchParams: AskUserParams = {
    questions: [
      {
        question: "Which runtime?",
        options: [{ label: "Node" }, { label: "Bun" }],
      },
      {
        question: "Which formats?",
        multiple: true,
        options: [{ label: "ESM" }, { label: "CJS" }],
      },
      {
        question: "Publish to npm?",
        options: [{ label: "Yes" }, { label: "No" }],
      },
    ],
  };

  it("lets the user go back from Q2 to revise Q1, and from Q3 to revise multi-select Q2", async () => {
    const { ctx, calls, dialogs } = ctxWithRecorder({
      select: [
        "Bun", // Q1: initially pick Bun
        "Node", // Q1 revisit: change to Node
        "← Back to previous question", // Q3: go back to Q2 to add CJS
        "Yes", // Q3: select Yes
      ],
    });
    const pending = askUserExecute(batchParams, ctx);

    // Q2 has Back row; picking it means Q1 was wrong.
    const q2 = await untilDialogs(dialogs, 1);
    expect(q2.list()).toContain("← Back to previous question");
    activate(q2, "← Back to previous question");

    // Q2 again: select ESM and confirm
    const q2Again = await untilDialogs(dialogs, 2);
    activate(q2Again, "[ ] ESM");
    activate(q2Again, "✓ Done (1 selected)");

    // Q2 revisit after Q3 still has ESM checked
    const q2Revisit = await untilDialogs(dialogs, 3);
    expect(q2Revisit.list()).toEqual([
      "[✓] ESM",
      "[ ] CJS",
      "[ ] Other (type your answer)",
      "✓ Done (1 selected)",
      "← Back to previous question",
    ]);
    activate(q2Revisit, "[ ] CJS");
    activate(q2Revisit, "✓ Done (2 selected)");

    const result = (await pending) as { content: { text: string }[] };

    const selectCalls = calls.filter((call) => call.method === "select");
    // Q1 initial has no Back row
    expect(selectCalls[0]!.args).toEqual([
      "[1/3] Which runtime?",
      ["Node", "Bun", "Other (type your answer)"],
    ]);
    // Q1 revisit shows current answer in title
    expect((selectCalls[1]!.args as [string, string[]])[0]).toBe(
      "[1/3] Which runtime? (current: Bun)",
    );

    expect(result.content[0]!.text).toBe(
      answeredText(
        ["Which runtime?", ["Node"]],
        ["Which formats?", ["ESM", "CJS"]],
        ["Publish to npm?", ["Yes"]],
      ),
    );
  });

  it("keeps the answers already given when a later question is dismissed", async () => {
    const { ctx } = ctxWithRecorder({ select: ["Bun", undefined] });
    const result = (await askUserExecute(
      {
        questions: [
          { question: "Runtime?", options: [{ label: "Node" }, { label: "Bun" }] },
          { question: "Package name?", options: [{ label: "core" }, { label: "plugin" }] },
        ],
      },
      ctx,
    )) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(
      `User has answered your questions: "Runtime?"="Bun". The user dismissed the remaining questions without answering.`,
    );
  });
});

describe("askUserExecute — options are required", () => {
  it.each([
    { name: "no options at all", options: undefined },
    { name: "a single option", options: [{ label: "only" }] },
    { name: "labels that are all blank", options: [{ label: "  " }, { label: "" }] },
    { name: "nine options", options: Array.from({ length: 9 }, (_, i) => ({ label: `o${i}` })) },
  ])("rejects a question with $name before opening a dialog", async ({ options }) => {
    const { ctx, calls } = ctxWithRecorder({ editor: "freeform" });
    const result = await askUserExecute(
      { questions: [{ question: "Q?", options } as never] },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("needs 2-8 options");
    expect(calls).toEqual([]);
  });
});

describe.each([false, true])("askUserExecute — option identity (multiple=%s)", (multiple) => {
  it.each([
    { name: "duplicate labels", options: [{ label: "A" }, { label: "A" }] },
    { name: "trimmed duplicate labels with different descriptions", options: [{ label: " A ", description: "first" }, { label: "A", description: "second" }] },
  ])("rejects $name across the full batch before opening UI", async ({ options }) => {
    const { ctx, calls, working } = ctxWithRecorder({ select: "OK" });
    const result = await askUserExecute({ questions: [
      { question: "First?", options: [{ label: "OK" }, { label: "Fine" }] },
      { question: "Second?", options, multiple },
    ] }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("question 2");
    expect(result.content[0]!.text).toContain("Use unique labels");
    expect(calls).toEqual([]);
    expect(working).toEqual([]);
  });

  it.each([
    "Other (type your answer)", "← Back to previous question",
    "✓ Done (0 selected)", "✓ Done (2 selected)",
  ])("rejects reserved label %s", async (label) => {
    const { ctx, calls } = ctxWithRecorder({});
    const result = await askUserExecute({ questions: [{
      question: "Pick?", options: [{ label: ` ${label} ` }, { label: "Safe" }], multiple,
    }] }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("generated Other/Back/Done row");
    expect(calls).toEqual([]);
  });
});

describe("subagent child sessions", () => {
  // Regression guard for a real wedge: a child's dialogs have no answerer
  // (docs/agents/host-api.md, "Headless child sessions"), so every ask_user call
  // used to wait forever and the whole child sat blocked until its wall-clock timeout.
  it("does not register ask_user in a child session", () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    expect(registeredTool()).toBeUndefined();
  });

  it("registers ask_user outside a child session", () => {
    expect(registeredTool()?.name).toBe("ask_user");
  });

  it("fails fast, without opening a dialog, when execute is reached in a child", async () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const { ctx, calls } = ctxWithRecorder({ select: "A" }, { mode: "rpc" });
    const result = (await askUserExecute(
      { questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] },
      ctx,
    )) as AskUserToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("subagent");
    expect(calls).toEqual([]);
  });

  it("names the child session even when the parameters are invalid", async () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    const { ctx, calls } = ctxWithRecorder({ select: "A" }, { mode: "rpc" });
    const result = (await askUserExecute({ questions: [] }, ctx)) as AskUserToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("subagent");
    expect(calls).toEqual([]);
  });
});

describe("askUserExecute — guard rails", () => {
  it("fails explicitly when no dialog-capable UI exists", async () => {
    const { ctx } = ctxWithRecorder({}, { hasUI: false });
    const result = (await askUserExecute(
      { questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] },
      ctx,
    )) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("No interactive UI");
  });

  it("fails on an empty questions array or blank question", async () => {
    const { ctx } = ctxWithRecorder({});
    const emptyArr = (await askUserExecute({ questions: [] }, ctx)) as { isError?: boolean };
    expect(emptyArr.isError).toBe(true);

    const blankQ = (await askUserExecute({ questions: [{ question: "  ", options: [] }] }, ctx)) as {
      isError?: boolean;
    };
    expect(blankQ.isError).toBe(true);
  });

  it("does not open the TUI editor when abort follows an Other selection", async () => {
    const { ctx, calls } = ctxWithRecorder({ editor: "late answer" });
    const controller = new AbortController();
    ctx.ui.select = async () => {
      controller.abort();
      return "Other (type your answer)";
    };
    const result = await askUserExecute({ questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] }, ctx, controller.signal);
    expect(result.content[0]!.text).toContain("dismissed");
    expect(calls).toHaveLength(0);
  });

  it("ignores a freeform answer submitted after the run was aborted", async () => {
    const { ctx } = ctxWithRecorder({ select: "Other (type your answer)" });
    const controller = new AbortController();
    ctx.ui.editor = async () => {
      controller.abort();
      return "late answer";
    };
    const result = await askUserExecute(
      { questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] },
      ctx,
      controller.signal,
    );
    expect(result.content[0]!.text).toContain("dismissed");
  });
});

describe("askUserExecute — working spinner suppression", () => {
  // Regression guard for a real hang: a dialog left open for 86 minutes while
  // Pi's working spinner re-rendered the whole alt-screen frame every 80ms was
  // enough to wedge Windows Terminal (Application Hang in the event log). Every
  // dialog must therefore run with the spinner hidden, and always restore it.

  const optionParams: AskUserParams = {
    questions: [
      {
        question: "Which test runner?",
        options: [{ label: "vitest" }, { label: "jest" }],
      },
    ],
  };

  it("hides the spinner for a normal pick and restores it afterwards", async () => {
    const { ctx, working } = ctxWithRecorder({ select: "vitest" });
    const result = (await askUserExecute(optionParams, ctx)) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe(answeredText(["Which test runner?", ["vitest"]]));
    expect(working).toEqual([false, true]);
  });

  it("hides the spinner around a freeform answer too", async () => {
    const { ctx, working } = ctxWithRecorder({ select: "Other (type your answer)", editor: "both" });
    const result = (await askUserExecute(
      { questions: [{ question: "Notes?", options: [{ label: "A" }, { label: "B" }] }] },
      ctx,
    )) as {
      content: { text: string }[];
    };
    expect(result.content[0]!.text).toBe(answeredText(["Notes?", ["both"]]));
    expect(working).toEqual([false, true, false, true]);
  });

  it("still restores the spinner when the user dismisses the dialog", async () => {
    const { ctx, working } = ctxWithRecorder({ select: undefined });
    const result = (await askUserExecute(optionParams, ctx)) as { content: { text: string }[] };
    expect(result.content[0]!.text).toContain("dismissed");
    // A dismiss that leaked `setWorkingVisible(false)` would kill the spinner
    // for the rest of the session — worse than not fixing the hang at all.
    expect(working).toEqual([false, true]);
  });

  it("hides and restores once per dialog in the Other path (two dialogs, fully symmetric)", async () => {
    const { ctx, working, calls } = ctxWithRecorder({
      select: "Other (type your answer)",
      editor: "mocha",
    });
    const result = (await askUserExecute(optionParams, ctx)) as { content: { text: string }[] };
    expect(calls.map((c) => c.method)).toEqual(["select", "editor"]);
    expect(result.content[0]!.text).toBe(answeredText(["Which test runner?", ["mocha"]]));
    expect(working).toEqual([false, true, false, true]);
    expect(working.filter((v) => v === false)).toHaveLength(2);
    expect(working.filter((v) => v === true)).toHaveLength(2);
    expect(working[0]).toBe(false);
    expect(working.at(-1)).toBe(true);
  });

  it("never touches the spinner outside TUI mode", async () => {
    const select = ctxWithRecorder({ select: "vitest" }, { mode: "rpc" });
    await askUserExecute(optionParams, select.ctx);
    expect(select.working).toEqual([]);

    const other = ctxWithRecorder({ select: "Other (type your answer)", input: "rpc answer" }, { mode: "rpc" });
    await askUserExecute(
      { questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }] },
      other.ctx,
    );
    expect(other.working).toEqual([]);
  });

  it("restores the spinner when the dialog throws, and still propagates the error", async () => {
    const { ctx, calls, working } = ctxWithRecorder({});
    const ui = ctx.ui as unknown as {
      select: (title: string, options: string[]) => Promise<string | undefined>;
    };
    ui.select = async (title: string, options: string[]) => {
      calls.push({ method: "select", args: [title, options] });
      throw new Error("dialog exploded");
    };

    await expect(askUserExecute(optionParams, ctx)).rejects.toThrow("dialog exploded");
    expect(working).toEqual([false, true]);
  });
});
