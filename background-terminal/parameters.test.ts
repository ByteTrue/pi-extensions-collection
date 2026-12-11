import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  registerBackgroundKillTool,
  registerBackgroundRunTool,
  registerBackgroundStatusTool,
} from "./background-terminal.js";
import { registerOne } from "./test-helpers.js";

const TOOLS = [
  ["background_run", registerBackgroundRunTool, { command: "echo hi" }],
  ["background_status", registerBackgroundStatusTool, { id: "bg_1" }],
  ["background_kill", registerBackgroundKillTool, { id: "bg_1" }],
] as const;

describe("tool parameters", () => {
  for (const [name, register, valid] of TOOLS) {
    it(`${name} refuses a parameter its schema does not declare`, () => {
      const tool = registerOne(register);
      const hostTool = tool as unknown as Parameters<typeof validateToolArguments>[0];
      const call = (args: Record<string, unknown>): ToolCall => ({
        type: "toolCall",
        id: "call",
        name: tool.name,
        arguments: args as ToolCall["arguments"],
      });

      expect(() => validateToolArguments(hostTool, call(valid))).not.toThrow();
      expect(() => validateToolArguments(hostTool, call({ ...valid, worktree: true }))).toThrow();
    });
  }
});
