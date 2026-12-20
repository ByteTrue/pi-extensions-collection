import { join } from "node:path";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  createExtensionHarness,
  extensionCtxFor as ctxFor,
  removeIsolatedTmpdir,
  stubIsolatedAgentDir,
  type ExtensionEventHandler,
} from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));

import registerBackgroundTerminal, { MANAGER_TASKS_KEY, manager, runningBackgroundWork } from "./background-terminal.js";

stubIsolatedAgentDir("background-index-");
afterAll(removeIsolatedTmpdir);

const harness = () => createExtensionHarness(registerBackgroundTerminal);

describe("background-terminal extension", () => {
  it("registers the three background tools; no built-in name is shadowed", () => {
    const { toolNames, commandNames, events, rendererTypes } = harness();
    expect(toolNames.sort()).toEqual(["background_kill", "background_run", "background_status"]);
    expect(commandNames).toEqual(["background"]);
    expect(events.sort()).toEqual(["agent_settled", "agent_start", "context", "session_shutdown", "session_start", "session_switch", "tool_result", "turn_end"]);
    expect(rendererTypes).toEqual(["background-exit"]);
    expect(toolNames).not.toContain("bash");
    expect(toolNames).not.toContain("powershell");
  });

  it("hints on repeated live log reads without changing the read result or other sessions", async () => {
    const { handlers, sent } = harness();
    const session = "read-progress";
    const ctx = { ...ctxFor(session), cwd: process.cwd() };
    await handlers.session_start!({}, ctx);
    await handlers.agent_start!({}, ctx);
    const task = manager.start("fixture", ctx.cwd, session, {
      operations: { exec: (_command, _cwd, { signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) },
    });
    const read = (offset: number, path = task.outputPath, owner = ctx) => handlers.tool_result!({
      toolName: "read", input: { path, offset, limit: 10 }, content: [{ type: "text", text: "result" }],
    }, owner);
    const next = () => handlers.context!({ messages: [] }, ctx);
    try {
      expect(await read(1)).toBeUndefined();
      await read(11);
      await read(11, join(ctx.cwd, task.id + ".log"));
      await read(11, task.outputPath, { ...ctx, ...ctxFor("foreign") });
      expect(await next()).toBeUndefined();
      expect(await read(11)).toBeUndefined();
      expect(await next()).toMatchObject({ messages: [{ role: "custom", content: expect.stringContaining("end your turn") }] });
      expect(await next()).toBeUndefined();
      expect(sent).toEqual([]);
      await read(11);
      await manager.stopAndWait(task.id, session);
      expect(await next()).toBeUndefined();
    } finally {
      await manager.clearSession(session);
    }
  });

  it("claims no fact owned by the separate bash-timeout entry", () => {
    // BYTE-10: this package is independent of bash-timeout, so its prompt text must not
    // describe a default timeout that only exists when that other entry is enabled.
    const guidelines = harness()
      .tools.flatMap((tool) => tool.promptGuidelines ?? [])
      .join("\n");
    expect(guidelines).not.toMatch(/bash-timeout|2[- ]minute|120[- ]?s(?:ec(?:ond)?s?)?/i);
  });

  const callToolResult = (
    handlers: Record<string, ExtensionEventHandler>,
    toolName: string,
    text: string | null,
    options: { isError?: boolean; command?: string; sessionId?: string } = {},
  ) => handlers.tool_result!({
    type: "tool_result",
    toolCallId: "t1",
    toolName,
    isError: options.isError ?? true,
    input: toolName === "read" ? { path: "missing.txt" } : { command: options.command ?? "cmd" },
    content: text === null ? [] : [{ type: "text", text }],
    details: {},
  }, ctxFor(options.sessionId ?? "timeout-test")) as Promise<{ content?: Array<{ type: string; text?: string }> } | undefined>;

  it("appends a background_run hint when a bash command times out", async () => {
    const { handlers } = harness();
    const inputText = "Server running at http://localhost:3000\n\nCommand timed out after 120 seconds";
    const result = await callToolResult(
      handlers,
      "bash",
      inputText,
      { command: "npm run dev", sessionId: "timeout-hint" },
    );

    const text = result?.content?.map((part) => part.text ?? "").join("\n") ?? "";
    expect(text).toContain("Server running at http://localhost:3000");
    expect(text).toContain("Command timed out after 120 seconds");
    expect(text).toContain("background_run");
    const appendedHint = text.slice(inputText.length);
    expect(appendedHint).not.toMatch(/bash-timeout|2[- ]minute|120[- ]?s(?:ec(?:ond)?s?)?/i);
  });

  it("handles bare bash timeout errors and the shell-exited-early timeout variant", async () => {
    const { handlers } = harness();

    const bare = await callToolResult(handlers, "bash", "Command timed out after 120 seconds", {
      command: "sleep 300",
      sessionId: "timeout-variants",
    });
    expect(bare?.content?.[0]?.text).toContain("Command timed out after 120 seconds\n\n");
    expect(bare?.content?.[0]?.text).toContain("background_run");

    const shellExit = await callToolResult(
      handlers,
      "bash",
      "Command timed out after 120 seconds. The shell exited with code 0 after 0.1 seconds, but background processes it started kept writing output until the timeout.",
      { command: "npm run dev &", sessionId: "timeout-variants" },
    );
    expect(shellExit?.content?.[0]?.text).toContain("kept writing output until the timeout.");
    expect(shellExit?.content?.[0]?.text).toContain("background_run");
  });

  it("leaves non-timeout bash failures, aborts, successful bash output, and other tools untouched", async () => {
    const { handlers } = harness();

    expect(await callToolResult(handlers, "bash", "Command timed out after 120 seconds\n\nCommand exited with code 1")).toBeUndefined();
    expect(await callToolResult(handlers, "bash", "Command timed out after 120 seconds\n\nCommand aborted")).toBeUndefined();
    expect(await callToolResult(handlers, "bash", null)).toBeUndefined();
    expect(await callToolResult(handlers, "bash", "Command timed out after 120 seconds", { isError: false })).toBeUndefined();
    expect(await callToolResult(handlers, "powershell", "Command timed out after 120 seconds")).toBeUndefined();
    expect(await callToolResult(handlers, "read", "Command timed out after 120 seconds")).toBeUndefined();
  });

  it("collapses completion messages by default and expands them with Pi's expanded state", () => {
    const { renderers } = harness();
    const renderer = renderers.get("background-exit")!;
    const message = { customType: "background-exit", content: "FIRST_LINE\nSECOND_LINE" } as Parameters<MessageRenderer>[0];
    const options = { expanded: false, outputPad: 1, keyText: () => "Ctrl+O", keyHint: () => "Ctrl+O" } as Parameters<MessageRenderer>[1];
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as Parameters<MessageRenderer>[2];

    const collapsed = renderer(message, { ...options, expanded: false }, theme)!.render(120).join("\n");
    expect(collapsed).toContain("FIRST_LINE");
    expect(collapsed).toContain("Ctrl+O");
    expect(collapsed).not.toContain("SECOND_LINE");
    const structured = {
      customType: "background-exit",
      content: "<shell id=\"bg_test\" state=\"completed\">\nSECOND_LINE",
      details: { id: "bg_test", status: "exited", command: "npm test" },
    } as Parameters<MessageRenderer>[0];
    const concise = renderer(structured, options, theme)!.render(120).join("\n");
    expect(concise).toContain("bg_test completed — npm test");
    expect(concise).not.toContain("<shell");
    const failed = renderer({ ...structured, details: { id: "bg_test", status: "exited", error: "ENOSPC", command: "npm test" } }, options, theme)!.render(120).join("\n");
    expect(failed).toContain("bg_test failed — npm test");
    const expanded = renderer(message, { ...options, expanded: true }, theme)!.render(120).join("\n");
    expect(expanded).toContain("SECOND_LINE");
  });

  it("publishes running shells from the default extension runtime to the shared global background-work registry", async () => {
    const { handlers } = harness();
    const sessionId = "global-work-registry-session";
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({}, ctx);
    let release!: (result: { exitCode: number }) => void;
    const task = manager.start("fixture-work", process.cwd(), sessionId, {
      operations: { exec: () => new Promise((resolve) => { release = resolve; }) },
    });
    try {
      expect(runningBackgroundWork(sessionId)).toEqual([{ kind: "shell", id: task.id, label: "fixture-work" }]);
    } finally {
      release({ exitCode: 0 });
      await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
    }
    expect(runningBackgroundWork(sessionId)).toEqual([]);
  });
});

describe("reload safety", () => {
  it("publishes RPC changes and completion when another module copy starts the task", async () => {
    const { handlers, sent } = harness();
    const sessionId = "rpc-second-copy";
    const setStatus = vi.fn();
    const ctx = { ...ctxFor(sessionId, setStatus), mode: "rpc" };
    await handlers.session_start!({}, ctx);
    await handlers.agent_start!({}, ctx);
    vi.resetModules();
    const second = await import("./background-terminal.js");
    expect(second.manager).not.toBe(manager);
    const task = second.manager.start("fixture", process.cwd(), sessionId, {
      operations: { exec: async () => ({ exitCode: 0 }) },
    });
    try {
      expect(setStatus).toHaveBeenLastCalledWith("background-terminal", JSON.stringify([
        { id: task.id, command: "fixture", status: "running", createdAt: task.createdAt },
      ]));
      await vi.waitFor(() => expect(setStatus.mock.lastCall?.[1]).toContain('"status":"exited"'));
      await handlers.agent_settled!({}, ctx);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.message.content).toContain(task.id);
    } finally {
      await manager.clearSession(sessionId);
    }
  });

  it("pins the task map, not the manager instance, so a reload picks up new methods", async () => {
    // /reload re-evaluates the module. If the instance were pinned, the old prototype would
    // keep serving calls after an upgrade-reload — the failure subagent.ts documents.
    const globals = globalThis as unknown as Record<symbol, unknown>;
    expect(globals[MANAGER_TASKS_KEY]).toBeInstanceOf(Map);
    const first = manager;
    const pinned = globals[MANAGER_TASKS_KEY];
    vi.resetModules();
    const reloaded = await import("./background-terminal.js");
    expect(reloaded.manager).not.toBe(first);
    // The pin is the task map and it is the same map across the reload; the manager is new.
    expect(globals[MANAGER_TASKS_KEY]).toBe(pinned);
    expect(globals[MANAGER_TASKS_KEY]).toBeInstanceOf(Map);
  });
});
