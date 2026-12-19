import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import registerBackgroundTerminal from "./background-terminal.js";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";
import { createExtensionHarness, removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

const SESSION_ID = "background-command-test-session";

interface Fixture {
  runtime: BackgroundTerminalRuntime;
  harness: ReturnType<typeof createExtensionHarness>;
  runCommand: (ctx: ExtensionCommandContext, args?: string) => Promise<void> | void;
  storageDir: string;
}

const fixtures: Fixture[] = [];

function createFixture(): Fixture {
  const storageDir = mkdtempSync(join(tmpdir(), "bt-command-"));
  const runtime = createBackgroundTerminalRuntime({ storageDir });
  const harness = createExtensionHarness((pi) => registerBackgroundTerminal(pi, { runtime }));
  const handler = harness.command("background").handler;
  const fixture: Fixture = {
    runtime,
    harness,
    runCommand: (ctx, args = "") => handler(args, ctx),
    storageDir,
  };
  fixtures.push(fixture);
  return fixture;
}

function makeContext(
  select: (title: string, options: string[]) => string | undefined,
  confirm = true,
  mode: "tui" | "rpc" = "tui",
) {
  const ui = {
    select: vi.fn(async (title: string, options: string[]) => select(title, options)),
    confirm: vi.fn(async () => confirm),
    editor: vi.fn(async (_title: string, _prefill: string) => undefined),
    notify: vi.fn(),
    setStatus: vi.fn(),
  };
  const ctx = {
    hasUI: true,
    mode,
    sessionManager: { getSessionId: () => SESSION_ID },
    ui,
  } as unknown as ExtensionCommandContext;
  return { ctx, ui };
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    const { ctx } = makeContext(() => undefined);
    await fixture.harness.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
    rmSync(fixture.storageDir, { recursive: true, force: true });
  }
});

describe("/background command", () => {
  it("lists a running command, opens its output, then returns through the menus", async () => {
    const { runtime, runCommand } = createFixture();
    const started = runtime.manager.start(
      'node -e "console.log(\'menu output\'); setInterval(() => {}, 1000)"',
      process.cwd(),
      SESSION_ID,
    );
    await vi.waitFor(() => expect(runtime.manager.get(started.id, SESSION_ID)?.tail).toContain("menu output"), { timeout: 8000 });

    let selectCount = 0;
    const { ctx, ui } = makeContext((_title, options) => {
      selectCount += 1;
      if (selectCount === 1) return options[0];
      if (selectCount === 2) {
        expect(options).toEqual(["View output", "Kill", "Back"]);
        return "View output";
      }
      return options.at(-1);
    });

    await runCommand(ctx);

    expect(ui.editor).toHaveBeenCalledWith(expect.stringContaining("Output"), expect.stringContaining("menu output"));
    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it.each(["long line", "many lines"])("shows a bounded recent preview for %s without reading the log", async (shape) => {
    const { runtime, runCommand } = createFixture();
    const output = shape === "long line"
      ? "old output\n" + "x".repeat(12_000) + "\n\x1b[31mnewest output\x1b[0m\n"
      : Array.from({ length: 100 }, (_, index) => "line " + index).join("\n") + "\n";
    const started = runtime.manager.start("unused", process.cwd(), SESSION_ID, {
      operations: { exec: async (_command, _cwd, { onData, signal }) => {
        onData(Buffer.from(output));
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      } },
    });
    let selections = 0;
    const { ctx, ui } = makeContext((_title, options) => {
      selections++;
      if (selections === 1) return options[0];
      if (selections === 2) return "View output";
      return options.at(-1);
    });
    await runCommand(ctx);
    expect(ui.editor).toHaveBeenCalledWith(expect.stringContaining("Output preview"), expect.any(String));
    const preview = ui.editor.mock.calls[0]![1];
    expect(preview.length).toBeLessThan(4600 + started.outputPath.length);
    expect(preview).toContain(started.outputPath);
    expect(preview).toContain("50 MiB");
    expect(preview).toContain("[earlier output omitted]");
    expect(preview).not.toContain("\x1b");
    if (shape === "long line") {
      expect(preview).not.toContain("old output");
      expect(preview).toContain("newest output");
    } else {
      expect(preview).not.toContain("line 49\n");
      expect(preview).toContain("line 50\n");
      expect(preview).toContain("line 99");
    }
  });

  it("does not show finished commands in the management menu", async () => {
    const { runtime, runCommand } = createFixture();
    const started = runtime.manager.start('node -e ""', process.cwd(), SESSION_ID);
    await vi.waitFor(() => expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("exited"), { timeout: 8000 });
    const { ctx, ui } = makeContext(() => undefined);

    await runCommand(ctx);

    expect(ui.select).not.toHaveBeenCalled();
    expect(ui.notify).toHaveBeenCalledWith("No running background commands.", "info");
  });

  it("kills the selected running command without asking the user for an id", async () => {
    const { runtime, runCommand } = createFixture();
    const started = runtime.manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), SESSION_ID);

    let selectCount = 0;
    const { ctx, ui } = makeContext((_title, options) => {
      selectCount += 1;
      if (selectCount === 1) return options[0];
      if (selectCount === 2) return "Kill";
      return options.at(-1);
    });

    await runCommand(ctx);

    await vi.waitFor(() => expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("killed"), { timeout: 8000 });
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(ui.notify).toHaveBeenCalledWith("Background command stopped.", "info");
  });

  it("returns to the menu when stopping a command is canceled", async () => {
    const { runtime, runCommand } = createFixture();
    const started = runtime.manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), SESSION_ID);

    let selectCount = 0;
    const { ctx, ui } = makeContext(
      (_title, options) => {
        selectCount += 1;
        if (selectCount === 1) return options[0];
        if (selectCount === 2) return "Kill";
        return options.at(-1);
      },
      false,
    );

    await runCommand(ctx);

    expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("running");
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it("stops a task directly when invoked with /background stop <id> and refreshes rpc status", async () => {
    const { runtime, harness, runCommand } = createFixture();
    const { ctx, ui } = makeContext(() => undefined, true, "rpc");
    await harness.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    const started = runtime.manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), SESSION_ID);
    ui.setStatus.mockClear();

    await runCommand(ctx, `stop ${started.id}`);

    expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("killed");
    expect(ui.select).not.toHaveBeenCalled();
    expect(JSON.parse(ui.setStatus.mock.lastCall?.[1] as string)).toEqual([
      {
        id: started.id,
        command: started.command,
        status: "killed",
        createdAt: started.createdAt.toISOString(),
      },
    ]);
  });
});
