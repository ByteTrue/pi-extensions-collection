import { afterAll, beforeAll, vi } from "vitest";
import type { ExtensionAPI, ExtensionCommandContext, getShellConfig, MessageRenderer } from "@earendil-works/pi-coding-agent";

export type ExtensionEventHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

export interface SentExtensionMessage {
  message: { customType?: string; content?: string; details?: unknown };
  options?: { deliverAs?: string; triggerTurn?: boolean };
}

export interface RegisteredCommandOptions {
  description?: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
}

/**
 * Stubs PI_CODING_AGENT_DIR into a disposable directory without top-level node:os/node:fs imports
 * (test-helpers is loaded inside vi.mock("node:os") factories). Call before afterAll(removeIsolatedTmpdir).
 */
export function stubIsolatedAgentDir(prefix: string): void {
  let agentDir: string | undefined;
  beforeAll(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    agentDir = mkdtempSync(join(tmpdir(), prefix));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!agentDir) return;
    const { rmSync } = await import("node:fs");
    rmSync(agentDir, { recursive: true, force: true });
  });
}

/** Registers an extension via a minimal ExtensionAPI test double and exposes its hooks/messages. */
export function createExtensionHarness(register: (pi: ExtensionAPI) => void) {
  const toolNames: string[] = [];
  const commandNames: string[] = [];
  const commands: { name: string; options: RegisteredCommandOptions }[] = [];
  const events: string[] = [];
  const rendererTypes: string[] = [];
  const renderers = new Map<string, MessageRenderer>();
  const tools: RegisteredTool[] = [];
  const sent: SentExtensionMessage[] = [];
  let sendFailures = 0;
  const handlers: Record<string, ExtensionEventHandler> = {};
  const eventHandlers = new Map<string, ExtensionEventHandler[]>();
  const pi = {
    registerTool(tool: RegisteredTool) {
      toolNames.push(tool.name);
      tools.push(tool);
    },
    registerCommand(name: string, options: RegisteredCommandOptions) {
      commandNames.push(name);
      commands.push({ name, options });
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
      const list = eventHandlers.get(event) ?? [];
      list.push(handler);
      eventHandlers.set(event, list);
    },
  } as unknown as ExtensionAPI;

  register(pi);
  return {
    toolNames,
    commandNames,
    commands,
    events,
    rendererTypes,
    renderers,
    sent,
    handlers,
    eventHandlers,
    tools,
    tool(name: string): RegisteredTool {
      const found = tools.find((item) => item.name === name);
      if (!found) throw new Error(`tool not registered: ${name}`);
      return found;
    },
    command(name: string): RegisteredCommandOptions {
      const found = commands.find((item) => item.name === name);
      if (!found) throw new Error(`command not registered: ${name}`);
      return found.options;
    },
    failNextSend: () => { sendFailures++; },
  };
}

export const extensionCtxFor = (sessionId: string, setStatus = vi.fn()) => ({
  sessionManager: { getSessionId: () => sessionId },
  ui: { setStatus },
});

export interface RegisteredTool {
  name: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: () => void,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown }>;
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
  extra: { signal?: AbortSignal; mode?: "tui" | "rpc" | "json" | "print"; sessionFile?: string } = {},
): ReturnType<RegisteredTool["execute"]> {
  return tool.execute("call", params, extra.signal ?? new AbortController().signal, () => {}, {
    cwd: process.cwd(),
    mode: extra.mode ?? "tui",
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => extra.sessionFile },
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
