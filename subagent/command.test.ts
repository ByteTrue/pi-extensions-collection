import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  findAgentDefinition,
  runSubagentCommand,
  runSubagentConfigCommand,
  subagentManager,
  SUBAGENT_GUIDE_PROMPT,
} from "./subagent.js";

describe("/subagent and /subagent-config commands", () => {
  it("/subagent-config sends role guide prompt with active role summary and built-in override instructions", async () => {
    const messages: string[] = [];
    const pi = {
      sendUserMessage(content: string) {
        messages.push(content);
      },
    };

    await runSubagentConfigCommand(pi as never, "");
    assert.equal(messages.length, 1);
    assert.ok(messages[0]!.includes(SUBAGENT_GUIDE_PROMPT));
    assert.ok(messages[0]!.includes("Current roles:"));
    assert.ok(messages[0]!.includes("- explore ("));
    assert.ok(messages[0]!.includes("- general ("));
    // Idle invocation: the agent shows an overview and waits instead of calling tools.
    assert.ok(messages[0]!.includes("do not call any tool"));
    assert.ok(messages[0]!.includes("Change only the fields the user named"));
    assert.ok(!messages[0]!.includes("User request:"));

    await runSubagentConfigCommand(pi as never, "change explore model to haiku");
    assert.equal(messages.length, 2);
    assert.ok(messages[1]!.includes("User request: change explore model to haiku"));
  });

  it("merges partial user frontmatter onto built-in roles (explore, general) without losing built-in defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-override-"));
    try {
      mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
      writeFileSync(
        join(dir, ".pi", "agents", "explore.md"),
        "---\nmodel: custom/fast-model\nthinking: low\n---\n",
      );
      const { config, found, sourcePath } = findAgentDefinition(dir, "explore", true);
      assert.equal(found, true);
      assert.equal(config.model, "custom/fast-model");
      assert.equal(config.thinking, "low");
      // Preserves built-in explore defaults when omitted in override file:
      assert.deepEqual(config.tools, ["read", "bash", "grep", "find", "ls"]);
      assert.ok(config.description?.includes("Fast agent specialized for exploring codebases"));
      assert.ok(config.systemPrompt?.includes("You are a file search specialist"));
      assert.equal(sourcePath, join(dir, ".pi", "agents", "explore.md"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
