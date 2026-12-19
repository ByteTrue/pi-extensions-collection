import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import registerBackgroundTerminal from "./background-terminal.js";
import { createBackgroundTerminalRuntime } from "./runtime.js";
import { createExtensionHarness, removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOOLS = [
  ["background_run", { command: "echo hi" }],
  ["background_status", { id: "bg_1" }],
  ["background_kill", { id: "bg_1" }],
] as const;

describe("tool parameters", () => {
  for (const [name, valid] of TOOLS) {
    it(`${name} refuses a parameter its schema does not declare`, () => {
      const storageDir = mkdtempSync(join(tmpdir(), "bt-params-"));
      dirs.push(storageDir);
      const runtime = createBackgroundTerminalRuntime({ storageDir });
      const harness = createExtensionHarness((pi) => registerBackgroundTerminal(pi, { runtime }));
      const tool = harness.tool(name);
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
