import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  runSubagentCommand,
  subagentManager,
} from "./subagent.js";

describe("/subagent command", () => {
  it("/subagent browses tasks, shows status/output, and supports stopping a running task", async () => {
    const sessionId = "cmd-test-session";
    const controller = new AbortController();
    subagentManager.register({
      id: "sub_cmd_test_1",
      sessionId: "sub_child_1",
      parentSessionId: sessionId,
      description: "Audit codebase",
      agent: "explore",
      status: "running",
      output: "partial findings",
      startedAt: Date.now() - 2000,
      controller,
      notifyOnExit: false,
    });

    const editorCalls: Array<{ title: string; body: string }> = [];
    const notifications: string[] = [];
    const selections = [
      "[running] explore: Audit codebase (2s) — sub_cmd_test_1",
      "View status & output",
      "Stop task",
      "Back",
    ];
    let selectIdx = 0;

    const ctx = {
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        notify: (msg: string) => notifications.push(msg),
        select: async (_title: string, options: string[]) => {
          const next = selections[selectIdx++];
          if (!next) return "Back";
          return options.find((opt) => opt.startsWith("[running]") && next.startsWith("[running]")) ?? next;
        },
        editor: async (title: string, body: string) => {
          editorCalls.push({ title, body });
        },
        confirm: async () => true,
      },
    } as unknown as ExtensionCommandContext;

    try {
      await runSubagentCommand(ctx, "");
      assert.equal(editorCalls.length, 1);
      assert.ok(editorCalls[0]!.body.includes("[sub_cmd_test_1] explore · running"));
      assert.ok(editorCalls[0]!.body.includes("partial findings"));
      assert.equal(subagentManager.get("sub_cmd_test_1")?.status, "cancelled");
      assert.ok(notifications.some((n) => n.includes("Stopped sub_cmd_test_1")));
    } finally {
      await subagentManager.clearSession(sessionId);
    }
  });

  it("/subagent stop <id> stops a running task directly", async () => {
    const sessionId = "cmd-stop-session";
    subagentManager.register({
      id: "sub_direct_stop",
      parentSessionId: sessionId,
      description: "Long search",
      agent: "explore",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller: new AbortController(),
      notifyOnExit: false,
    });

    const notifications: string[] = [];
    const ctx = {
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify: (msg: string) => notifications.push(msg) },
    } as unknown as ExtensionCommandContext;

    try {
      await runSubagentCommand(ctx, "stop sub_direct_stop");
      assert.equal(subagentManager.get("sub_direct_stop")?.status, "cancelled");
      assert.ok(notifications.some((n) => n.includes("Stopped sub_direct_stop")));
    } finally {
      await subagentManager.clearSession(sessionId);
    }
  });
});
