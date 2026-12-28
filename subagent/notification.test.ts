import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { subagentOrphanDir } from "../shared/process-supervision.js";
import registerSubagent, { subagentManager } from "./subagent.js";
import { formatSubagentTaskStatus, SubagentTaskManager, type SubagentTaskRecord } from "./task-coordinator.js";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));

const agentDir = mkdtempSync(join(tmpdir(), "subagent-notices-"));
beforeAll(() => vi.stubEnv("PI_CODING_AGENT_DIR", agentDir));
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
  removeIsolatedTmpdir();
});

type Handler = (event?: unknown, ctx?: unknown) => unknown;

function harness() {
  const sent: Array<{ customType?: string; content: string; details?: unknown }> = [];
  const options: unknown[] = [];
  let sendFailures = 0;
  let sendCalls = 0;
  let failOnCall = 0;
  const handlers = new Map<string, Handler>();
  const renderers = new Map<string, MessageRenderer>();
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    registerSubagent({
      sendMessage: (message: { customType?: string; content: string; details?: unknown }, opts) => {
        options.push(opts);
        sendCalls++;
        if (sendCalls === failOnCall) throw new Error("transient shard failure");
        if (sendFailures > 0) {
          sendFailures--;
          throw new Error("transient send failure");
        }
        sent.push(message);
      },
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerMessageRenderer: (type: string, renderer: MessageRenderer) => renderers.set(type, renderer),
    } as Parameters<typeof registerSubagent>[0]);
  } finally {
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
  }
  return { sent, options, handlers, renderers, failNextSend: () => { sendFailures++; }, failSendOnCall: (call: number) => { failOnCall = call; } };
}

const ctxFor = (sessionId: string, file?: string) => ({
  sessionManager: { getSessionId: () => sessionId, getSessionFile: () => file },
  ui: { setStatus: () => {} },
});

function renderNotify(renderer: MessageRenderer, message: { customType?: string; content: string; details?: unknown }, expanded = false): string {
  return renderer(
    message as Parameters<MessageRenderer>[0],
    { expanded, outputPad: 1, keyText: () => "Ctrl+O", keyHint: () => "Ctrl+O" } as Parameters<MessageRenderer>[1],
    { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text } as Parameters<MessageRenderer>[2],
  )!.render(120).join("\n");
}

function task(id: string, parentSessionId: string): SubagentTaskRecord {
  return {
    id,
    sessionId: id,
    cwd: "/tmp",
    parentSessionId,
    description: id,
    status: "running",
    output: "",
    startedAt: Date.now(),
    controller: new AbortController(),
    notifyOnExit: true,
  };
}

describe("subagent completion delivery", () => {
  it("collapses completion messages by default and expands them with Pi's expanded state", () => {
    const { renderers } = harness();
    const renderer = renderers.get("subagent-notify")!;
    const message = { customType: "subagent-notify", content: "FIRST_LINE\nSECOND_LINE" };

    const collapsed = renderNotify(renderer, message, false);
    expect(collapsed).toContain("FIRST_LINE");
    expect(collapsed).toContain("Ctrl+O");
    expect(collapsed).not.toContain("SECOND_LINE");
    const structured = {
      customType: "subagent-exit",
      content: "<subagent sessionID=\"sub_test\">\nSECOND_LINE",
      details: { id: "sub_test", status: "succeeded", description: "Review patch" },
    };
    const concise = renderNotify(renderer, structured, false);
    expect(concise).toContain("sub_test completed — Review patch");
    expect(concise).not.toContain("<subagent");
    const expanded = renderNotify(renderer, message, true);
    expect(expanded).toContain("SECOND_LINE");
  });
  it("does not report a dead owner's run automatically after restart", async () => {
    const orphanDir = subagentOrphanDir();
    mkdirSync(orphanDir, { recursive: true });
    const dir = mkdtempSync(join(orphanDir, "run-99999999-"));
    const parentSessionId = "interrupted-parent";
    const taskId = "sub_interrupted";
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "running" }));
    writeFileSync(join(dir, "continuation.json"), JSON.stringify({ taskId, parentSessionId, sessionId: "sub_child" }));
    const runtime = harness();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("owner exited"), { code: "ESRCH" });
    });
    try {
      await runtime.handlers.get("session_start")?.({}, ctxFor("other-parent"));
      expect(kill).toHaveBeenCalledWith(99999999, 0);
    } finally {
      kill.mockRestore();
    }
    await runtime.handlers.get("agent_settled")?.();
    expect(runtime.sent).toHaveLength(0);
    await runtime.handlers.get("session_start")?.({}, ctxFor(parentSessionId));
    await runtime.handlers.get("agent_settled")?.();
    expect(runtime.sent).toHaveLength(0);
    const next = harness();
    await next.handlers.get("session_start")?.({}, ctxFor(parentSessionId));
    await next.handlers.get("agent_settled")?.();
    expect(next.sent).toHaveLength(0);
    await subagentManager.clearSession(parentSessionId);
  });

  it("does not enqueue interrupted notices until explicit steering", async () => {
    const parentSessionId = "interrupted-retry";
    const profile = mkdtempSync(join(tmpdir(), "retry-"));
    const orphanDir = subagentOrphanDir();
    mkdirSync(orphanDir, { recursive: true });
    const dir = mkdtempSync(join(orphanDir, `run-${process.pid}-`));
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "failed", limitReason: "interrupted" }));
    writeFileSync(join(dir, "continuation.json"), JSON.stringify({
      taskId: "sub_retry", parentSessionId, sessionId: "sub_retry_child", agentDir: profile,
    }));
    process.env.PI_CODING_AGENT_DIR = profile;
    try {
      const runtime = harness();
      await runtime.handlers.get("session_start")?.({}, ctxFor(parentSessionId));
      await runtime.handlers.get("agent_settled")?.();
      expect(runtime.sent).toHaveLength(0);
      await runtime.handlers.get("session_switch")?.({}, ctxFor(parentSessionId));
      await runtime.handlers.get("agent_settled")?.();
      expect(runtime.sent).toHaveLength(0);
    } finally {
      process.env.PI_CODING_AGENT_DIR = agentDir;
    }
  });

  it("only suggests continuing a limited isolated task after verified clean settlement", async () => {
    const parent = "limited-isolation";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(parent));
    for (const result of [{ kind: "branch", branch: "saved", mergeCommand: "git merge saved" }, { kind: "clean" }] as const) {
      const record = task("sub_" + result.kind, parent);
      record.worktree = { settled: true, repoCwd: "/repo", worktreePath: "/tmp/isolated", result };
      subagentManager.register(record);
      subagentManager.complete(record.id, "work", true, false, { reason: "max_turns", text: "turn limit" });
      await runtime.handlers.get("agent_settled")?.();
      expect(record).toMatchObject({ partial: true, status: "failed" });
      expect(runtime.options.at(-1)).toEqual({ deliverAs: "steer", triggerTurn: true });
      for (const text of [runtime.sent.at(-1)!.content, formatSubagentTaskStatus(record)]) {
        if (result.kind === "clean") expect(text).toContain("subagent_steer");
        else {
          expect(text).toContain("branch saved");
          expect(text).not.toContain("subagent_steer");
        }
      }
    }
    await subagentManager.clearSession(parent);
  });

  it("delivers a pending completion only to the original file after a fork and reload", async () => {
    const id = "same-id";
    const owner = Proxy.revocable(ctxFor(id, "owner.jsonl"), {});
    const original = harness();
    await original.handlers.get("session_start")?.({}, owner.proxy);
    subagentManager.register({ ...task("sub_fork", id), parentSessionFile: "owner.jsonl" });
    await original.handlers.get("session_shutdown")?.({ reason: "reload" }, owner.proxy);
    owner.revoke();
    subagentManager.complete("sub_fork", "private result", false);

    const fork = harness();
    const copy = Proxy.revocable(ctxFor(id, "fork.jsonl"), {});
    await fork.handlers.get("session_start")?.({}, copy.proxy);
    await fork.handlers.get("session_shutdown")?.({ reason: "reload" }, copy.proxy);
    copy.revoke();
    expect(fork.sent).toHaveLength(0);
    const reopened = harness();
    await reopened.handlers.get("session_start")?.({}, ctxFor(id, "owner.jsonl"));
    await vi.waitFor(() => expect(reopened.sent).toHaveLength(1));
    expect(reopened.sent[0]?.content).toContain("private result");
    await subagentManager.clearSession(id, undefined, "owner.jsonl");
  });

  it("requeues a completion that lands between reload shutdown and the new session_start", async () => {
    const sessionId = "subagent-reload-handoff";
    const oldRuntime = harness();
    await oldRuntime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await oldRuntime.handlers.get("agent_start")?.();
    subagentManager.register(task("sub_reload_handoff", sessionId));
    await oldRuntime.handlers.get("session_shutdown")?.({ reason: "reload" });

    subagentManager.complete("sub_reload_handoff", "finished during handoff", false);
    expect(oldRuntime.sent).toHaveLength(0);

    const newRuntime = harness();
    await newRuntime.handlers.get("session_start")?.({}, ctxFor(sessionId));

    await vi.waitFor(() => expect(newRuntime.sent).toHaveLength(1));
    expect(newRuntime.sent[0]?.content).toContain("finished during handoff");
    await subagentManager.clearSession(sessionId);
  });

  it("retains a failed shutdown notification until the session is reopened", async () => {
    const sessionId = "subagent-shutdown-send-retry";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await runtime.handlers.get("agent_start")?.();
    subagentManager.register(task("sub_shutdown_retry", sessionId));
    subagentManager.complete("sub_shutdown_retry", "shutdown result", false);
    runtime.failNextSend();

    await runtime.handlers.get("session_shutdown")?.({ reason: "switch" }, ctxFor(sessionId));
    expect(runtime.sent).toHaveLength(0);
    expect(subagentManager.get("sub_shutdown_retry")?.notificationPending).toBe(true);
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));

    await vi.waitFor(() => expect(runtime.sent).toHaveLength(1));
    expect(runtime.sent[0]?.content).toContain("shutdown result");
    await subagentManager.clearSession(sessionId);
  });

  it("keeps running tasks and queued notices private across a same-ID file switch", async () => {
    const sid = "subagent-shared-id";
    const ctx = (file: string) => ({ ...ctxFor(sid), sessionManager: { getSessionId: () => sid, getSessionFile: () => file } });
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctx("owner.jsonl"));
    await runtime.handlers.get("agent_start")?.();
    const record = { ...task("sub_private", sid), parentSessionFile: "owner.jsonl" };
    const running = { ...task("sub_running_private", sid), parentSessionFile: "owner.jsonl" };
    subagentManager.register(record);
    subagentManager.register(running);
    subagentManager.complete(record.id, "private result", false);
    await runtime.handlers.get("session_switch")?.({}, ctx("copy.jsonl"));
    await runtime.handlers.get("agent_settled")?.();
    await runtime.handlers.get("session_shutdown")?.({ reason: "switch" }, ctx("copy.jsonl"));
    expect(runtime.sent).toEqual([]);
    expect(running.status).toBe("running");
    await runtime.handlers.get("session_start")?.({}, ctx("owner.jsonl"));
    await runtime.handlers.get("agent_settled")?.();
    expect(runtime.sent).toHaveLength(1);
    expect(runtime.sent[0]?.content).toContain("private result");
    await subagentManager.clearSession(sid);
  });

  it("restores only the original parent notice after memory is lost", async () => {
    const sessionId = "subagent-durable-restart";
    const ctx = (sessionFile: string) => ({
      ...ctxFor(sessionId),
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
    });
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctx("owner.jsonl"));
    await runtime.handlers.get("agent_start")?.();
    const record = task("sub_durable_restart", sessionId);
    record.parentSessionFile = "owner.jsonl";
    record.agent = "explore";
    record.description = "Check durable metadata";
    record.revivedFrom = "sub_previous";
    subagentManager.register(record);
    subagentManager.complete("sub_durable_restart", "persisted child result", false);
    await subagentManager.clearSession(sessionId);
    const state = globalThis as unknown as Record<symbol, unknown>;
    delete state[Symbol.for("@bytetrue/pi-subagent.pending-exits")];

    const restored = harness();
    await restored.handlers.get("session_start")?.({}, ctx("copy.jsonl"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(restored.sent).toEqual([]);
    await restored.handlers.get("session_start")?.({}, ctx("owner.jsonl"));
    await vi.waitFor(() => expect(restored.sent).toHaveLength(1));
    expect(restored.sent[0]?.content).toContain("persisted child result");
    expect(restored.sent[0]?.details).toMatchObject({
      id: "sub_durable_restart",
      agent: "explore",
      description: "Check durable metadata",
      revivedFrom: "sub_previous",
      sessionId: "sub_durable_restart",
      status: "succeeded",
      cwd: "/tmp",
    });
    const collapsed = renderNotify(restored.renderers.get("subagent-notify")!, restored.sent[0]!);
    expect(collapsed).toContain("sub_durable_restart completed — Check durable metadata");
    await restored.handlers.get("turn_end")?.();
    expect(restored.sent).toHaveLength(1);
    expect(runtime.sent).toEqual([]);
  });

  it("keeps an undrained child until its eventual completion", async () => {
    vi.useFakeTimers();
    const manager = new SubagentTaskManager();
    const record = task("sub_late_shutdown", "late-shutdown");
    let drain!: () => void;
    record.done = new Promise<void>((resolve) => { drain = resolve; });
    const notices: string[] = [];
    manager.init((finished) => notices.push(finished.output));
    manager.register(record);
    try {
      const clearing = manager.clearSession(record.parentSessionId, () => {});
      await vi.advanceTimersByTimeAsync(5000);
      await clearing;
      expect(manager.get(record.id)).toBe(record);
      manager.complete(record.id, "late output", false, true);
      expect(notices).toEqual(["late output"]);
      drain();
      await manager.clearSession(record.parentSessionId);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      drain();
      vi.useRealTimers();
    }
  });

  it("bounds a burst of full completion messages with a summary", async () => {
    const sessionId = "subagent-bounded-batch";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await runtime.handlers.get("agent_start")?.();
    for (let index = 0; index < 101; index++) {
      const id = `sub_bounded_${index}`;
      const record = task(id, sessionId);
      if (index === 0) record.worktree = { settled: false, repoCwd: "/repo", worktreePath: "/isolated" };
      subagentManager.register(record);
      const limit = index < 2 ? { reason: "max_turns" as const, text: "turn limit" } : undefined;
      subagentManager.complete(id, "x".repeat(5000), !!limit, false, limit);
    }

    await runtime.handlers.get("agent_settled")?.({ aborted: false });

    expect(runtime.sent).toHaveLength(1);
    expect(runtime.sent[0]?.content.length).toBeLessThanOrEqual(50_000);
    expect(runtime.sent[0]?.content).toContain("101 background subagent tasks completed");
    expect(runtime.sent[0]?.content).toContain("Cannot continue task sub_bounded_0");
    expect(runtime.sent[0]?.content).toMatch(/sub_bounded_1 .*continue with subagent_steer/);
    expect(runtime.sent[0]?.details).toBeDefined();
    expect(JSON.stringify(runtime.sent[0]?.details)).not.toContain("xxxx");
    await subagentManager.clearSession(sessionId);
  });

  it("reports a run that stopped at a budget limit as failed, never as stopped or completed", async () => {
    const sessionId = "subagent-mixed-batch";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await runtime.handlers.get("agent_start")?.();
    subagentManager.register(task("sub_ok", sessionId));
    subagentManager.complete("sub_ok", "fine", false);
    subagentManager.register(task("sub_capped", sessionId));
    subagentManager.complete("sub_capped", "partial answer", true, false, { reason: "max_turns", text: "reached maximum limit of 2 turns (turns: 2)" });

    await runtime.handlers.get("agent_settled")?.({ aborted: false });

    const content = runtime.sent[0]?.content ?? "";
    // The grouped header keeps the host's "completed" wording (a group is settled); the body counts failures.
    expect(content).toContain("2 background subagent tasks completed, 1 failed");
    expect(content).toContain("⚠️ [Subagent task sub_capped failed: reached maximum limit of 2 turns (turns: 2) — partial output available]");
    expect(content).toContain('subagent_steer({ id: "sub_capped", message: "Continue remaining work" })');
    expect(content).not.toContain("sub_capped stopped:");
    await subagentManager.clearSession(sessionId);
  });

  it("delivers a large result by readable file pointer without summary omission", async () => {
    const sessionId = "subagent-result-file-notice";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await runtime.handlers.get("agent_start")?.();
    const resultDir = mkdtempSync(join(tmpdir(), "pi-subagent-result-"));
    const resultPath = join(resultDir, "result.md");
    const report = "完整报告 🔐\n".repeat(10_000);
    writeFileSync(resultPath, report, { encoding: "utf8", mode: 0o600, flag: "wx" });
    const pointer = `Complete subagent report (${report.length} characters): ${resultPath}\nRead this file for the complete, untruncated result.`;
    const record = task("sub_result_file_notice", sessionId);
    subagentManager.register(record);
    subagentManager.complete(record.id, pointer, false);
    try {
      await runtime.handlers.get("agent_settled")?.({ aborted: false });

      expect(runtime.sent).toHaveLength(1);
      expect(runtime.sent[0]?.content).toContain(resultPath);
      expect(runtime.sent[0]?.content).toContain("Read this file for the complete, untruncated result.");
      expect(runtime.sent[0]?.content).not.toContain("full results omitted");
      expect(runtime.sent[0]?.content).not.toContain(report.slice(0, 100));
      expect(runtime.sent[0]?.content.length).toBeLessThanOrEqual(50_000);
      expect(readFileSync(resultPath, "utf8")).toBe(report);
    } finally {
      await subagentManager.clearSession(sessionId);
      rmSync(resultDir, { recursive: true, force: true });
    }
  });

  it("recovers a legacy completion queued before the new session_start", async () => {
    const sessionId = "subagent-legacy-handoff";
    const oldRuntime = harness();
    await oldRuntime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await oldRuntime.handlers.get("agent_start")?.();
    const before = task("sub_legacy_before_init", sessionId);
    const after = task("sub_legacy_after_init", sessionId);
    subagentManager.register(before);
    subagentManager.register(after);
    await oldRuntime.handlers.get("session_shutdown")?.({ reason: "reload" });
    subagentManager.complete(before.id, "LEGACY_PENDING_BEFORE_INIT", false);
    before.notificationPending = undefined;
    delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("@bytetrue/pi-subagent.pending-exits")];
    const newRuntime = harness();

    subagentManager.complete(after.id, "LEGACY_RESULT", false);
    after.notificationPending = undefined;
    await newRuntime.handlers.get("session_start")?.({}, ctxFor(sessionId));

    await vi.waitFor(() => expect(newRuntime.sent).toHaveLength(1));
    expect(newRuntime.sent[0]?.content).toContain("LEGACY_RESULT");
    expect(newRuntime.sent[0]?.content).toContain("LEGACY_PENDING_BEFORE_INIT");
    await subagentManager.clearSession(sessionId);
  });

  it("retries on the next boundary after sendMessage throws", async () => {
    const sessionId = "subagent-send-retry";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    runtime.failNextSend();
    subagentManager.register(task("sub_send_retry", sessionId));
    subagentManager.complete("sub_send_retry", "retry me", false);
    await runtime.handlers.get("turn_end")?.();
    expect(runtime.sent).toHaveLength(0);

    await runtime.handlers.get("agent_settled")?.({ aborted: false });

    expect(runtime.sent).toHaveLength(1);
    expect(runtime.sent[0]?.content).toContain("retry me");
    await subagentManager.clearSession(sessionId);
  });

  it("ignores damaged storage without breaking lifecycle cleanup and can retry", async () => {
    const sessionId = "subagent-storage-retry";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await runtime.handlers.get("agent_start")?.();
    subagentManager.register(task("sub_storage_retry", sessionId));
    subagentManager.complete("sub_storage_retry", "saved result", false);
    const directory = join(agentDir, "completion-notices");
    const name = readdirSync(directory).find((name) => readFileSync(join(directory, name), "utf8").includes("sub_storage_retry"))!;
    const path = join(directory, name);
    const original = readFileSync(path, "utf8");
    await subagentManager.clearSession(sessionId);
    delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("@bytetrue/pi-subagent.pending-exits")];
    writeFileSync(path, "broken");
    const restored = harness();
    await restored.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await restored.handlers.get("agent_start")?.();
    try {
      await restored.handlers.get("turn_end")?.();
      expect(restored.sent).toHaveLength(0);
      writeFileSync(path, original);
      await restored.handlers.get("session_shutdown")?.({ reason: "quit" }, ctxFor(sessionId));
      expect(restored.sent).toHaveLength(1);
      expect(restored.sent[0]?.content).toContain("saved result");
    } finally {
      await subagentManager.clearSession(sessionId);
    }
  });

  it("chunks oversized summaries and keeps clone-safe terminal details", async () => {
    const sessionId = "subagent-summary-chunks";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    await runtime.handlers.get("agent_start")?.();
    const ids = Array.from({ length: 450 }, (_, index) => `sub_summary_${index}_${"a".repeat(100)}`);
    for (const id of ids) {
      subagentManager.register(task(id, sessionId));
      subagentManager.complete(id, "x".repeat(5000), false);
    }

    runtime.failSendOnCall(2);
    await runtime.handlers.get("agent_settled")?.({ aborted: false });
    expect(runtime.sent).toHaveLength(1);
    await runtime.handlers.get("agent_settled")?.({ aborted: false });

    expect(runtime.sent.length).toBeGreaterThan(1);
    const content = runtime.sent.map((notice) => notice.content).join("\n");
    const details = runtime.sent.flatMap((notice) => {
      if (Array.isArray(notice.details)) return notice.details as Record<string, unknown>[];
      return [notice.details as Record<string, unknown>];
    });
    for (const notice of runtime.sent) expect(notice.content.length).toBeLessThanOrEqual(50_000);
    for (const id of ids) expect(content).toContain(id);
    expect(details).toHaveLength(ids.length);
    expect(new Set(details.map((detail) => detail.id)).size).toBe(ids.length);
    for (const detail of details) {
      expect(detail.id).toMatch(/^sub_summary_/);
      expect(detail.status).toBe("succeeded");
      expect(detail.sessionId).toBe(detail.id);
      expect(detail.cwd).toBe("/tmp");
      expect(detail.output).toBeUndefined();
      expect(detail.progress).toBeUndefined();
    }
    await subagentManager.clearSession(sessionId);
  }, 30_000);

  it("uses the known child session pointer in a fast-child summary", async () => {
    const sessionId = "subagent-fast-summary";
    const runtime = harness();
    await runtime.handlers.get("session_start")?.({}, ctxFor(sessionId));
    const record = task("sub_fast_child", sessionId);
    record.sessionId = "sub_real_child";
    record.cwd = "/tmp/launch-cwd";
    subagentManager.register(record);
    subagentManager.complete(record.id, "x".repeat(60_000), false);

    await vi.waitFor(() => expect(runtime.sent).toHaveLength(1));
    expect(runtime.sent[0]?.content).toContain("sub_real_child");
    expect(runtime.sent[0]?.content).toContain("/tmp/launch-cwd");
    expect(runtime.sent[0]?.content).not.toContain("unavailable");
    await subagentManager.clearSession(sessionId);
  });

  it("evicts only delivered finished records beyond the fixed limit", () => {
    const manager = new SubagentTaskManager();
    const session = "history-session";
    const delivered: string[] = [];
    manager.init((record) => delivered.push(record.id), () => {});
    manager.register(task("still-running", session));
    const finished = Array.from({ length: 101 }, (_, index) => task(`finished-${index}`, session));
    for (const record of finished) {
      manager.register(record);
      manager.complete(record.id, "done", false);
    }

    expect(manager.list(session)).toHaveLength(102);
    expect(manager.get(finished[0]!.id)).toBeDefined();
    for (const id of delivered) manager.notificationDelivered(id);

    expect(manager.list(session)).toHaveLength(101);
    expect(manager.get("still-running")?.status).toBe("running");
    expect(manager.get(finished[0]!.id)).toBeUndefined();
    expect(manager.get(finished.at(-1)!.id)).toBeDefined();
  });
});
