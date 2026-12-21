import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, vi } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { subagentOrphanDir } from "../shared/process-supervision.js";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";
import { runSubagentCommand, subagentManager } from "./subagent.js";

vi.mock("node:os", async (importOriginal) =>
  (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal),
);
afterAll(removeIsolatedTmpdir);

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

  it("scopes direct stop and the task browser to the parent session file", async () => {
    const sessionId = "cmd-shared-session-id";
    const parentSessionFile = "C:/sessions/original.jsonl";
    const taskId = "sub_shared_session_file";
    subagentManager.register({
      id: taskId,
      sessionId: "sub_child_shared",
      parentSessionId: sessionId,
      parentSessionFile,
      description: "Private task",
      agent: "explore",
      status: "running",
      output: "private output",
      startedAt: Date.now(),
      controller: new AbortController(),
      notifyOnExit: false,
    });

    const notifications: string[] = [];
    const selections: string[] = [];
    const ctx = {
      hasUI: true,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => "C:/sessions/copied.jsonl",
      },
      ui: {
        notify: (message: string) => notifications.push(message),
        select: async (_title: string, options: string[]) => {
          selections.push(...options);
          return "Back";
        },
      },
    } as unknown as ExtensionCommandContext;

    try {
      await runSubagentCommand(ctx, `stop ${taskId}`);
      await runSubagentCommand(ctx, "");
      assert.equal(subagentManager.get(taskId)?.status, "running");
      assert.deepEqual(selections, []);
      assert.equal(notifications.filter((message) => message.includes(`No subagent task found with id "${taskId}"`)).length, 1);
      assert.ok(notifications.some((message) => message.includes("No subagent tasks in current session")));
    } finally {
      await subagentManager.clearSession(sessionId);
    }
  });

  it("shows interrupted runs in the owning session browser after a restart", async () => {
    const sessionId = "cmd-recovered-session";
    const parentSessionFile = join(tmpdir(), "owner.jsonl");
    const taskId = "sub_recovered_task_1";
    const root = tmpdir();
    const orphanDir = subagentOrphanDir(root);
    const runDir = join(orphanDir, "run-12345-AbCd12");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "continuation.json"),
      JSON.stringify({
        taskId,
        sessionId: "sub_child_recovered_1",
        parentSessionId: sessionId,
        parentSessionFile,
        cwd: root,
        description: "Interrupted task",
        agent: "explore",
        startedAt: Date.now() - 60_000,
      }),
    );
    writeFileSync(
      join(runDir, "status.json"),
      JSON.stringify({ state: "failed", partial: true, limitReason: "interrupted", endedAt: Date.now() }),
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", root);

    const optionsByCall: string[][] = [];
    const ctx = (file: string) =>
      ({
        hasUI: true,
        sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file },
        ui: {
          notify: () => undefined,
          select: async (_title: string, options: string[]) => {
            optionsByCall.push(options);
            return "Back";
          },
        },
      }) as unknown as ExtensionCommandContext;

    try {
      await runSubagentCommand(ctx(parentSessionFile), "");
      await runSubagentCommand(ctx(join(tmpdir(), "copy.jsonl")), "");

      assert.ok(optionsByCall[0]?.some((option) => option.includes(`[failed] explore: Interrupted task`) && option.includes(taskId)));
      assert.equal(optionsByCall.length, 1);
      assert.equal(subagentManager.get(taskId)?.parentSessionFile, parentSessionFile);
      assert.equal(subagentManager.get(taskId)?.status, "failed");
    } finally {
      await subagentManager.clearSession(sessionId, undefined, parentSessionFile);
      vi.unstubAllEnvs();
    }
  });

  it("rechecks ownership when a task is replaced while the browser is open", async () => {
    const sessionId = "cmd-replaced-session-id";
    const parentSessionFile = "C:/sessions/owner.jsonl";
    const taskId = "sub_replaced_session_file";
    subagentManager.register({
      id: taskId,
      parentSessionId: sessionId,
      parentSessionFile,
      description: "Owned task",
      agent: "explore",
      status: "running",
      output: "owner output",
      startedAt: Date.now(),
      controller: new AbortController(),
      notifyOnExit: false,
    });

    const notifications: string[] = [];
    const editorCalls: string[] = [];
    let selectCount = 0;
    const ctx = {
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => parentSessionFile },
      ui: {
        notify: (message: string) => notifications.push(message),
        select: async (_title: string, options: string[]) => {
          selectCount++;
          if (selectCount === 1) return options.find((option) => option.startsWith("[running]")) ?? "Back";
          subagentManager.register({
            id: taskId,
            parentSessionId: sessionId,
            parentSessionFile: "C:/sessions/other.jsonl",
            description: "Other task",
            agent: "explore",
            status: "running",
            output: "other private output",
            startedAt: Date.now(),
            controller: new AbortController(),
            notifyOnExit: false,
          });
          return "View status & output";
        },
        editor: async (title: string) => editorCalls.push(title),
        confirm: async () => true,
      },
    } as unknown as ExtensionCommandContext;

    try {
      await runSubagentCommand(ctx, "");
      assert.deepEqual(editorCalls, []);
      assert.equal(subagentManager.get(taskId)?.status, "running");
      assert.ok(notifications.some((message) => message.includes(`No subagent task found with id "${taskId}"`)));
    } finally {
      await subagentManager.clearSession(sessionId);
    }
  });

  it.each(["replace task", "switch file"])("rechecks ownership after confirming a stop: %s", async (change) => {
    const sessionId = "cmd-confirm-session-id";
    const parentSessionFile = "C:/sessions/owner-confirm.jsonl";
    const taskId = "sub_confirm_replaced_session_file";
    let currentFile = parentSessionFile;
    const task = {
      id: taskId,
      parentSessionId: sessionId,
      parentSessionFile,
      description: "Owned task",
      agent: "explore",
      status: "running" as const,
      output: "owner output",
      startedAt: Date.now(),
      notifyOnExit: false,
    };
    subagentManager.register({ ...task, controller: new AbortController() });

    const notifications: string[] = [];
    let selectCount = 0;
    const ctx = {
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => currentFile },
      ui: {
        notify: (message: string) => notifications.push(message),
        select: async (_title: string, options: string[]) => {
          selectCount++;
          if (selectCount > 2) return "Back";
          return selectCount === 1
            ? options.find((option) => option.startsWith("[running]")) ?? "Back"
            : "Stop task";
        },
        confirm: async () => {
          if (change === "switch file") {
            currentFile = "C:/sessions/copied.jsonl";
            return true;
          }
          subagentManager.register({
            ...task,
            parentSessionFile: "C:/sessions/other-confirm.jsonl",
            controller: new AbortController(),
          });
          return true;
        },
      },
    } as unknown as ExtensionCommandContext;

    try {
      await runSubagentCommand(ctx, "");
      assert.equal(subagentManager.get(taskId)?.status, "running");
      assert.ok(notifications.some((message) => message.includes(`No subagent task found with id "${taskId}"`)));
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
