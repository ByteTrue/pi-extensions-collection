import { vi } from "vitest";
import type { ExtensionAPI, getShellConfig, MessageRenderer } from "@earendil-works/pi-coding-agent";

export type ExtensionEventHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

export interface SentExtensionMessage {
  message: { customType?: string; content?: string; details?: unknown };
  options?: { deliverAs?: string; triggerTurn?: boolean };
}

/** Registers an extension via a minimal ExtensionAPI test double and exposes its hooks/messages. */
export function createExtensionHarness(register: (pi: ExtensionAPI) => void) {
  const toolNames: string[] = [];
  const commandNames: string[] = [];
  const events: string[] = [];
  const rendererTypes: string[] = [];
  const renderers = new Map<string, MessageRenderer>();
  const tools: { name: string; promptGuidelines?: string[] }[] = [];
  const sent: SentExtensionMessage[] = [];
  let sendFailures = 0;
  const handlers: Record<string, ExtensionEventHandler> = {};
  const pi = {
    registerTool(tool: { name: string; promptGuidelines?: string[] }) {
      toolNames.push(tool.name);
      tools.push(tool);
    },
    registerCommand(name: string) {
      commandNames.push(name);
    },
    registerMessageRenderer(type: string, renderer: MessageRenderer) {
      rendererTypes.push(type);
      renderers.set(type, renderer);
    },
    sendMessage(message: SentExtensionMessage["message"], options?: SentExtensionMessage["options"]) {
      if (sendFailures > 0) {
        sendFailures--;
        throw new Error("transient send failure");
      }
      sent.push({ message, options });
    },
    on(event: string, handler: ExtensionEventHandler) {
      events.push(event);
      handlers[event] = handler;
    },
  } as unknown as ExtensionAPI;

  register(pi);
  return { toolNames, commandNames, events, rendererTypes, renderers, sent, handlers, tools, failNextSend: () => { sendFailures++; } };
}

export const extensionCtxFor = (sessionId: string, setStatus = vi.fn()) => ({
  sessionManager: { getSessionId: () => sessionId },
  ui: { setStatus },
});

export interface RegisteredTool {
  name: string;
  parameters: { properties?: Record<string, unknown>; required?: string[] };
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: () => void,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>;
}

/** Registers one tool through a minimal ExtensionAPI double and returns it. */
export function registerOne(register: (pi: ExtensionAPI) => void): RegisteredTool {
  const tools: RegisteredTool[] = [];
  const pi = {
    registerTool(tool: RegisteredTool) {
      tools.push(tool);
    },
  } as unknown as ExtensionAPI;
  register(pi);
  const tool = tools[0];
  if (!tool) throw new Error("no tool was registered");
  return tool;
}

/**
 * `vi.mock("node:os", …)` factory that gives the test file its own temp root. A Background Task keeps its state in
 * `<tmpdir>/background-terminal`, and vitest runs test files in parallel workers: with a shared root one file's
 * sweep or cleanup deletes another file's fixtures. Vitest terminates a worker without running its
 * `process.on("exit")` handlers, so the file removes the root itself:
 *
 *   vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
 *   afterAll(removeIsolatedTmpdir);
 */
// One module instance per test file: `isolatedTmpdir()` records the roots it creates, and the file's
// `afterAll(removeIsolatedTmpdir)` deletes them.
const isolatedRoots = new Set<string>();
let removeIsolatedRoot: ((path: string) => void) | undefined;

export async function isolatedTmpdir(importOriginal: () => Promise<typeof import("node:os")>): Promise<typeof import("node:os")> {
  const actual = await importOriginal();
  const { mkdtempSync, rmSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const { join } = await vi.importActual<typeof import("node:path")>("node:path");
  const isolated = mkdtempSync(join(actual.tmpdir(), "pi-background-terminal-"));
  isolatedRoots.add(isolated);
  removeIsolatedRoot ??= (path) => rmSync(path, { recursive: true, force: true });
  return { ...actual, tmpdir: () => isolated };
}

/**
 * Removes the temp roots `isolatedTmpdir()` created for this file. It only ever deletes roots that function
 * created, so a test file that imports it without the `node:os` mock cannot delete the real temporary directory.
 */
export function removeIsolatedTmpdir(): void {
  for (const root of isolatedRoots) removeIsolatedRoot?.(root);
  isolatedRoots.clear();
}

export function call(
  tool: RegisteredTool,
  params: Record<string, unknown>,
  sessionId: string,
  extra: { signal?: AbortSignal; mode?: "tui" | "rpc" | "json" | "print" } = {},
): ReturnType<RegisteredTool["execute"]> {
  return tool.execute("call", params, extra.signal ?? new AbortController().signal, () => {}, {
    cwd: process.cwd(),
    mode: extra.mode ?? "tui",
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => null },
    model: { provider: "test", id: "test-model" },
    thinkingLevel: "low",
  });
}

// Copied from Pi's WINDOWS_ENV_COMMAND_RUNNER (dist/utils/shell.js, not exported): on Windows Pi starts Bash
// with this runner instead of the command in argv, because Cygwin command lines truncate at ~8 KB. The command must
// arrive in PI_BASH_COMMAND or the runner exits 127.
export const ENV_RUNNER = ': "${PI_BASH_COMMAND?pi: the command was not passed in PI_BASH_COMMAND}"; eval -- "unset PI_BASH_COMMAND; $PI_BASH_COMMAND"';

/**
 * Builds a getShellConfig() result for one command transport. Pin it in every test that asserts on what Pi returns, so
 * the expectation never follows the machine running the suite.
 */
export function shellConfig(transport: "argv" | "stdin" | "env", shell: string): ReturnType<typeof getShellConfig> {
  if (transport === "stdin") return { shell, args: ["-s"], commandTransport: "stdin" };
  if (transport === "env") return { shell, args: ["-c", ENV_RUNNER], commandTransport: "env" };
  return { shell, args: ["-c"] };
}
