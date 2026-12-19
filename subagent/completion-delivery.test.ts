import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachCompletionDelivery,
  createCompletionDeliveryHub,
  formatCompletionBatches,
  registerCompletionSource,
  type Completion,
  type CompletionDeliveryHub,
  type CompletionFormatAdapter,
  type CompletionTaskRef,
} from "../shared/completion-delivery.js";

const dirs: string[] = [];
const hubs: CompletionDeliveryHub[] = [];

function isolatedHub() {
  const hub = createCompletionDeliveryHub();
  hubs.push(hub);
  return hub;
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-delivery-unit-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const hub of hubs.splice(0)) hub.dispose();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function source(
  hub: CompletionDeliveryHub,
  id: string,
  sessionId: string,
  send: Parameters<CompletionDeliveryHub["registerSource"]>[1]["send"],
) {
  const pending: Completion[] = [];
  const delivery = hub.registerSource(id, { sessionId: () => sessionId, pending: () => pending.slice(), send });
  const add = (taskId: string) => {
    const completion: Completion = {
      message: { customType: id, content: taskId, display: true, details: { id: taskId } },
      delivered: () => { pending.splice(pending.indexOf(completion), 1); },
    };
    pending.push(completion);
  };
  return { delivery, pending, add };
}

interface FakeTask extends CompletionTaskRef {
  body: string;
}

function makeAdapter(overrides: Partial<CompletionFormatAdapter<FakeTask>> = {}): CompletionFormatAdapter<FakeTask> {
  return {
    customType: "test-exit",
    fullSeparator: "\n\n",
    fullHeader: (batch) => `${batch.length} tasks finished:\n\n`,
    formatFull: (task) => `<task id="${task.id}">${task.body}</task>`,
    summaryHeader: (batch) => `${batch.length} tasks summarized:`,
    formatSummaryLine: (task, maxLineChars) => `- ${task.id}`.slice(0, maxLineChars),
    details: (task) => ({ id: task.id, body: task.body }),
    summaryDetails: (task) => ({ id: task.id, summarized: true }),
    ...overrides,
  };
}

function fakePi() {
  const handlers = new Map<string, (event?: unknown, ctx?: any) => unknown>();
  const sent: Array<{ message: unknown; options?: unknown }> = [];
  let failSends = 0;
  return {
    handlers,
    sent,
    failNextSend: () => { failSends++; },
    pi: {
      on: (event: string, handler: (event?: unknown, ctx?: any) => unknown) => {
        handlers.set(event, handler);
      },
      sendMessage: (message: unknown, options?: unknown) => {
        if (failSends > 0) {
          failSends--;
          throw new Error("send failed");
        }
        sent.push({ message, options });
      },
    },
  };
}

const ctxFor = (sessionId: string) => ({ sessionManager: { getSessionId: () => sessionId } });

describe("shared completion delivery", () => {
  it("delivers shell and child results with one continuation, preserving their replay data", () => {
    const hub = isolatedHub();
    const send = vi.fn();
    const shell = source(hub, "background-exit", "parent", send);
    const child = source(hub, "subagent-notify", "parent", send);
    const foreign = source(hub, "foreign", "other-parent", send);
    shell.add("bg_one");
    child.add("sub_one");
    child.add("sub_two");
    foreign.add("foreign-task");
    shell.delivery.flush();
    child.delivery.flush();
    expect(send.mock.calls.map(([message]) => message.details.id)).toEqual(["bg_one", "sub_one", "sub_two"]);
    expect(send.mock.calls.map(([, options]) => options)).toEqual([
      { deliverAs: "steer", triggerTurn: false },
      { deliverAs: "steer", triggerTurn: false },
      { deliverAs: "steer", triggerTurn: true },
    ]);
    expect(foreign.pending).toHaveLength(1);
  });

  it("coalesces nearby idle completions across sources", async () => {
    vi.useFakeTimers();
    const hub = isolatedHub();
    const send = vi.fn();
    const shell = source(hub, "shell", "parent", send);
    const child = source(hub, "child", "parent", send);
    shell.add("bg_one");
    shell.delivery.schedule();
    await vi.advanceTimersByTimeAsync(25);
    child.add("sub_one");
    child.delivery.schedule();
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.filter(([, options]) => options.triggerTurn)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains failed deliveries and retries without replaying accepted cards", () => {
    const hub = isolatedHub();
    const send = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("offline"); });
    const shell = source(hub, "shell", "parent", send);
    const child = source(hub, "child", "parent", send);
    shell.add("bg_one");
    child.add("sub_one");
    shell.delivery.flush();
    expect(shell.pending).toHaveLength(0);
    expect(child.pending).toHaveLength(1);
    child.delivery.flush();
    expect(send.mock.calls.map(([message]) => message.content)).toEqual(["bg_one", "sub_one", "sub_one"]);
    expect(send.mock.calls[2]?.[1].triggerTurn).toBe(true);
    expect(child.pending).toHaveLength(0);
  });

  it("uses the replacement runtime after reload and cancels idle wake-ups on shutdown", async () => {
    vi.useFakeTimers();
    const hub = isolatedHub();
    const oldSend = vi.fn();
    const old = source(hub, "shell", "parent", oldSend);
    old.add("old");
    old.delivery.schedule();
    const send = vi.fn();
    const fresh = source(hub, "shell", "parent", send);
    fresh.add("fresh");
    old.delivery.flush();
    await vi.advanceTimersByTimeAsync(50);
    expect(oldSend).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    fresh.add("shutdown");
    fresh.delivery.schedule();
    fresh.delivery.cancel();
    fresh.delivery.flush(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1].triggerTurn).toBe(false);
  });

  it("batches full items under 50 KB and chunks summaries once the batch overflows", () => {
    const adapter = makeAdapter();
    const small = formatCompletionBatches(
      [
        { id: "t1", parentSessionId: "p", body: "alpha" },
        { id: "t2", parentSessionId: "p", body: "beta" },
      ],
      adapter,
    );
    expect(small).toHaveLength(1);
    expect(small[0]?.summarized).toBe(false);
    expect(small[0]?.content).toBe('2 tasks finished:\n\n<task id="t1">alpha</task>\n\n<task id="t2">beta</task>');

    const huge = Array.from({ length: 12 }, (_, index) => ({
      id: `task_${index}_${"z".repeat(8)}`,
      parentSessionId: "p",
      body: "x".repeat(5_000),
    }));
    const bounded = formatCompletionBatches(huge, { ...adapter, batchCapChars: 120 });
    expect(bounded.length).toBeGreaterThan(1);
    for (const chunk of bounded) {
      expect(chunk.summarized).toBe(true);
      expect(chunk.content.length).toBeLessThanOrEqual(120);
    }
    expect(bounded.flatMap((chunk) => chunk.tasks.map((task) => task.id))).toEqual(huge.map((task) => task.id));
  });

  it("attaches full session lifecycle hooks including busy gating, session_switch, reload, and error callbacks", async () => {
    vi.useFakeTimers();
    const hub = isolatedHub();
    const storageDir = tempDir();
    const host = fakePi();
    const delivered: string[] = [];
    const persistErrors: string[] = [];
    const flushErrors: string[] = [];
    const shutdownCalls: Array<{ isReload: boolean; sessionId: string | null }> = [];
    const controller = attachCompletionDelivery<FakeTask>({
      id: "unit-source",
      hub,
      storageDir,
      format: makeAdapter(),
      pi: host.pi,
      onDelivered: (task) => delivered.push(task.id),
      onPersistError: (task) => persistErrors.push(task.id),
      onFlushError: (error) => flushErrors.push(String(error)),
      hooks: {
        onSessionShutdown: (_event, _ctx, info) => {
          shutdownCalls.push({ isReload: info.isReload, sessionId: info.sessionId });
        },
      },
    });

    await host.handlers.get("session_start")?.({}, ctxFor("sess-a"));
    host.handlers.get("agent_start")?.({}, ctxFor("sess-a"));
    expect(controller.isBusy()).toBe(true);
    controller.enqueue({ id: "a1", parentSessionId: "sess-a", body: "done-a1" });
    await vi.advanceTimersByTimeAsync(100);
    expect(host.sent).toHaveLength(0);

    // Switching to sess-b cancels sess-a's work and flushes only sess-b's pending notices.
    controller.enqueue({ id: "b1", parentSessionId: "sess-b", body: "done-b1" });
    await host.handlers.get("agent_settled")?.({}, ctxFor("sess-a"));
    expect(host.sent).toHaveLength(1);
    expect((host.sent[0]?.message as { details: { id: string } }).details.id).toBe("a1");

    host.handlers.get("agent_start")?.({}, ctxFor("sess-a"));
    controller.enqueue({ id: "a2", parentSessionId: "sess-a", body: "later-a2" });
    await host.handlers.get("agent_settled")?.({}, ctxFor("sess-a"));
    host.sent.length = 0;

    controller.enqueue({ id: "b2", parentSessionId: "sess-b", body: "waiting-b2" });
    await host.handlers.get("session_switch")?.({}, ctxFor("sess-b"));
    await vi.advanceTimersByTimeAsync(60);
    expect(host.sent).toHaveLength(1);
    expect((host.sent[0]?.message as { content: string }).content).toContain("done-b1");
    expect((host.sent[0]?.message as { content: string }).content).toContain("waiting-b2");
    expect(delivered).toEqual(["a1", "a2", "b1", "b2"]);

    // Reload flushes pending completions before clearing sessionId.
    controller.enqueue({ id: "b3", parentSessionId: "sess-b", body: "reload-b3" });
    host.handlers.get("agent_start")?.({}, ctxFor("sess-b"));
    await host.handlers.get("session_shutdown")?.({ reason: "reload" }, ctxFor("sess-b"));
    expect(shutdownCalls).toContainEqual({ isReload: true, sessionId: "sess-b" });
    expect((host.sent.at(-1)?.message as { content: string }).content).toContain("reload-b3");

    // Real shutdown distinguishes isReload=false and suppresses auto-flush.
    await host.handlers.get("session_start")?.({}, ctxFor("sess-b"));
    const sentBeforeQuit = host.sent.length;
    controller.enqueue({ id: "b4", parentSessionId: "sess-b", body: "quit-b4" });
    await host.handlers.get("session_shutdown")?.({ reason: "quit" }, ctxFor("sess-b"));
    expect(shutdownCalls.at(-1)).toEqual({ isReload: false, sessionId: "sess-b" });
    expect(host.sent).toHaveLength(sentBeforeQuit);

    // turn_end delivers while busy.
    await host.handlers.get("session_start")?.({}, ctxFor("sess-c"));
    host.handlers.get("agent_start")?.({}, ctxFor("sess-c"));
    controller.enqueue({ id: "c1", parentSessionId: "sess-c", body: "turn-c1" });
    host.handlers.get("turn_end")?.({}, ctxFor("sess-c"));
    expect((host.sent.at(-1)?.message as { content: string }).content).toContain("turn-c1");

    // Persist failure path is reachable via onPersistError.
    const blockedDir = join(tempDir(), "file-not-dir");
    writeFileSync(blockedDir, "blocked");
    const brokenController = attachCompletionDelivery<FakeTask>({
      id: "broken-persist",
      hub: isolatedHub(),
      storageDir: blockedDir,
      format: makeAdapter(),
      pi: host.pi,
      onPersistError: (task) => persistErrors.push(task.id),
    });
    expect(brokenController.enqueue({ id: "fail-1", parentSessionId: "sess-c", body: "x" })).toBe(false);
    expect(persistErrors).toEqual(["fail-1"]);
    expect(flushErrors).toEqual([]);
  });

  it("pins the default delivery hub on Symbol.for('pi-extensions.completion-delivery') for /reload continuity", () => {
    const state = (globalThis as unknown as Record<symbol, { sources: Map<string, unknown>; timers: Map<string, ReturnType<typeof setTimeout>> }>)[
      Symbol.for("pi-extensions.completion-delivery")
    ]!;
    const send = vi.fn();
    const delivery = registerCompletionSource("reload-compat", {
      sessionId: () => "compat-session",
      pending: () => [],
      send,
    });
    try {
      expect(state.sources.has("reload-compat")).toBe(true);
      delivery.flush();
      expect(send).not.toHaveBeenCalled();
    } finally {
      delivery.cancel();
      state.sources.delete("reload-compat");
    }
  });
});
