import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import registerBashTimeout, {
  registerBashDefaultTimeout,
  TIMEOUT_SECTION,
  timeoutSection,
} from "./bash-timeout.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type FakeToolCall = {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
};
function harness(register: (pi: ExtensionAPI) => void) {
  const handlers: Record<string, Handler> = {};
  const pi = {
    on(event: string, handler: Handler) {
      handlers[event] = handler;
    },
  } as unknown as ExtensionAPI;
  register(pi);
  return handlers;
}

const event = (toolName: string, input: Record<string, unknown>): FakeToolCall => ({
  type: "tool_call",
  toolCallId: "t1",
  toolName,
  input,
});

describe("registerBashDefaultTimeout", () => {
  it("forces 120s into bash calls that did not pass a timeout", async () => {
    const handlers = harness(registerBashDefaultTimeout);
    const call = event("bash", { command: "find /" });
    await handlers["tool_call"]?.(call, {});
    expect(call.input).toEqual({ command: "find /", timeout: 120 });
  });

  it("forces 120s into bash calls no matter what timeout the model passes", async () => {
    const handlers = harness(registerBashDefaultTimeout);
    for (const timeout of [0, 1, 60, 120, 180, 300, 1800, 120_000, 99_999_999, -5, Number.NaN, null, "300"]) {
      const call = event("bash", { command: "find /", timeout });
      await handlers["tool_call"]?.(call, {});
      expect(call.input.timeout).toBe(120);
    }
  });

  it("forces 120s into powershell calls that did not pass a timeout", async () => {
    const handlers = harness(registerBashDefaultTimeout);
    const call = event("powershell", { command: "Get-ChildItem /" });
    await handlers["tool_call"]?.(call, {});
    expect(call.input).toEqual({ command: "Get-ChildItem /", timeout: 120 });
  });

  it("forces 120s into powershell calls regardless of the passed timeout", async () => {
    const handlers = harness(registerBashDefaultTimeout);
    for (const timeout of [0, 30, 120, 300, 600, 120_000]) {
      const call = event("powershell", { command: "Get-ChildItem /", timeout });
      await handlers["tool_call"]?.(call, {});
      expect(call.input.timeout).toBe(120);
    }
  });

  it("ignores non-shell tool calls", async () => {
    const handlers = harness(registerBashDefaultTimeout);
    const call = event("read", { path: "/tmp/x" });
    await handlers["tool_call"]?.(call, {});
    expect(call.input).toEqual({ path: "/tmp/x" });
  });

  it("ignores waitSeconds (not a real powershell parameter — the hook keys only on timeout)", async () => {
    const handlers = harness(registerBashDefaultTimeout);
    const call = event("powershell", { command: "npm run dev", waitSeconds: 5 });
    await handlers["tool_call"]?.(call, {});
    expect(call.input).toEqual({ command: "npm run dev", timeout: 120, waitSeconds: 5 });
  });
});

describe("disclosure of the default", () => {
  const event = () => ({ sections: {} as Record<string, string> });

  it("states the fixed 120s kill and that the timeout parameter cannot change it", () => {
    const handlers = harness(registerBashTimeout);
    const options = event();
    handlers["before_agent_start"]?.({ systemPromptOptions: options }, {});
    const text = options.sections[TIMEOUT_SECTION];
    // Literal 120: the documented contract, not the implementation's constant.
    expect(text).toContain("120 seconds");
    expect(text).not.toContain("300 seconds");
    expect(text).toMatch(/timeout parameter is ignored/i);
    expect(text).toMatch(/cannot raise or remove/i);
  });

  it("stays self-contained when background_run is absent", () => {
    expect(timeoutSection()).not.toContain("background_");
    expect(timeoutSection(false)).not.toContain("background_");
  });

  it("points long commands at background_run only when that tool is active", () => {
    const handlers: Record<string, Handler> = {};
    const piWithBackground = {
      on(event: string, handler: Handler) {
        handlers[event] = handler;
      },
      getActiveTools: () => ["bash", "background_run", "powershell"],
    } as unknown as ExtensionAPI;
    registerBashTimeout(piWithBackground);
    const withBackground = event();
    handlers["before_agent_start"]?.({ systemPromptOptions: withBackground }, {});
    expect(withBackground.sections[TIMEOUT_SECTION]).toContain("background_run");
    expect(withBackground.sections[TIMEOUT_SECTION]).toMatch(/use background_run/i);

    const without = harness(registerBashTimeout);
    const noBackground = event();
    without["before_agent_start"]?.({ systemPromptOptions: noBackground }, {});
    expect(noBackground.sections[TIMEOUT_SECTION]).not.toContain("background_");
  });
});

describe("bash-timeout extension", () => {
  it("registers no tools or commands and leaves tool results untouched", () => {
    const toolNames: string[] = [];
    const commandNames: string[] = [];
    const events: string[] = [];
    const pi = {
      registerTool(tool: { name: string }) {
        toolNames.push(tool.name);
      },
      registerCommand(name: string) {
        commandNames.push(name);
      },
      on(event: string) {
        events.push(event);
      },
    } as unknown as ExtensionAPI;

    registerBashTimeout(pi);

    expect(toolNames).toEqual([]);
    expect(commandNames).toEqual([]);
    // tool_call applies the default; before_agent_start tells the model it exists.
    expect(events).toEqual(["tool_call", "before_agent_start"]);
  });
});
