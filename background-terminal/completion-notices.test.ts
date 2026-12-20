import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  createExtensionHarness,
  extensionCtxFor as ctxFor,
  removeIsolatedTmpdir,
  stubIsolatedAgentDir,
} from "./test-helpers.js";

// Retained only for the single default-global-key /reload compatibility test at the end of this file.
vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: vi.fn((...args: Parameters<typeof actual.createWriteStream>) => actual.createWriteStream(...args)),
  };
});
import * as fs from "node:fs";
import registerBackgroundTerminal, { manager as defaultManager } from "./background-terminal.js";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";

stubIsolatedAgentDir("background-notices-");
afterAll(removeIsolatedTmpdir);

const tracked: Array<{ runtime: BackgroundTerminalRuntime; sessionIds: string[]; dir?: string }> = [];

afterEach(async () => {
  for (const entry of tracked.splice(0)) {
    for (const sessionId of entry.sessionIds) {
      await entry.runtime.manager.clearSession(sessionId);
    }
    if (entry.dir) rmSync(entry.dir, { recursive: true, force: true });
  }
});

interface HarnessOptions {
  storageDir?: string;
  completionStorageDir?: string;
  runtime?: BackgroundTerminalRuntime;
  pendingKey?: symbol;
  sessionIds?: string[];
}

function harness(options: HarnessOptions = {}) {
  const ownsDir = !options.storageDir && !options.runtime;
  const storageDir = options.storageDir ?? options.runtime?.storageDir() ?? mkdtempSync(join(tmpdir(), "bt-notices-"));
  const completionStorageDir = options.completionStorageDir ?? join(storageDir, "completion-notices");
  const runtime = options.runtime ?? createBackgroundTerminalRuntime({ storageDir });
  const sessionIds = options.sessionIds ?? [];
  if (!options.runtime) {
    tracked.push({ runtime, sessionIds, dir: ownsDir ? storageDir : undefined });
  }
  const trackSession = (sessionId: string) => {
    if (!sessionIds.includes(sessionId)) sessionIds.push(sessionId);
    return sessionId;
  };
  const h = createExtensionHarness((pi) =>
    registerBackgroundTerminal(pi, {
      runtime,
      storageDir,
      completionStorageDir,
      pendingKey: options.pendingKey,
    }),
  );
  return { ...h, runtime, manager: runtime.manager, storageDir, completionStorageDir, trackSession };
}

// Wait long enough for the exit callback chain (stream close -> onExit) to run after the
// task status flips to "exited", so "nothing was sent" means buffered, not merely late.
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe("background-terminal completion notices", () => {
  it("wakes the agent on completion with steer + triggerTurn, which is what replaces polling", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("notify-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));

    manager.start('node -e "console.log(\'notify-payload\')"', process.cwd(), sessionId);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });

    expect(sent[0]?.options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(sent[0]?.message.customType).toBe("background-exit");
    expect(sent[0]?.message.content).toContain('state="completed"');
    expect(sent[0]?.message.content).toContain("Exit code: 0");
    expect(sent[0]?.message.content).toContain("notify-payload");
  });

  it("does not deliver another session's completion into this session", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(trackSession("mine")));

    const otherSession = trackSession("someone-else");
    const foreign = manager.start('node -e "console.log(\'other\')"', process.cwd(), otherSession);
    // Wait for it to genuinely finish, so "nothing was sent" means filtered, not merely not-yet-done.
    await vi.waitFor(() => expect(manager.get(foreign.id, otherSession)?.status).toBe("exited"), { timeout: 8000 });

    expect(sent).toEqual([]);
  });

  it("shows the running count in the footer and hides it again at zero", async () => {
    const { handlers, manager, trackSession } = harness();
    const sessionId = trackSession("status-session");
    const setStatus = vi.fn();
    const ctx = ctxFor(sessionId, setStatus);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);

    const first = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), sessionId);
    const second = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), sessionId);
    expect(setStatus).toHaveBeenLastCalledWith("background-terminal", "bg:2");

    manager.kill(first.id, sessionId);
    await vi.waitFor(() => expect(setStatus).toHaveBeenLastCalledWith("background-terminal", "bg:1"), { timeout: 8000 });

    manager.kill(second.id, sessionId);
    await vi.waitFor(() => expect(setStatus).toHaveBeenLastCalledWith("background-terminal", undefined), {
      timeout: 8000,
    });
  });

  it("emits JSON task roster in setStatus when running in rpc mode", async () => {
    const { handlers, manager, trackSession } = harness();
    const sessionId = trackSession("rpc-status-session");
    const setStatus = vi.fn();
    const ctx = { ...ctxFor(sessionId, setStatus), mode: "rpc" as const };
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    expect(setStatus).toHaveBeenLastCalledWith("background-terminal", "[]");

    const task = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), sessionId);
    expect(JSON.parse(setStatus.mock.lastCall?.[1] as string)).toEqual([
      {
        id: task.id,
        command: 'node -e "setInterval(() => {}, 1000)"',
        status: "running",
        createdAt: task.createdAt.toISOString(),
      },
    ]);

    await manager.stopAndWait(task.id, sessionId);
    expect(JSON.parse(setStatus.mock.lastCall?.[1] as string)).toEqual([
      {
        id: task.id,
        command: 'node -e "setInterval(() => {}, 1000)"',
        status: "killed",
        createdAt: task.createdAt.toISOString(),
      },
    ]);
  });

  it("survives /reload but clears tasks and their output files on a real session end", async () => {
    const { handlers, manager, trackSession } = harness();
    const sessionId = trackSession("reload-test-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);

    const task = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), sessionId);

    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "reload" }, ctx);
    expect(manager.get(task.id, sessionId)?.status).toBe("running");
    expect(existsSync(task.outputPath)).toBe(true);

    await handlers.session_start?.({ type: "session_start", reason: "reload" }, ctx);
    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);

    expect(manager.get(task.id, sessionId)).toBeNull();
    await vi.waitFor(() => expect(existsSync(task.outputPath)).toBe(false), { timeout: 8000 });
  });

  it("coalesces completions while the agent is busy into a single wake-up message", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("batch-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);

    const first = manager.start('node -e "console.log(\'batch-one\')"', process.cwd(), sessionId);
    const second = manager.start('node -e "console.log(\'batch-two\')"', process.cwd(), sessionId);
    await vi.waitFor(() => {
      expect(manager.get(first.id, sessionId)?.status).toBe("exited");
      expect(manager.get(second.id, sessionId)?.status).toBe("exited");
    }, { timeout: 8000 });
    await settle();
    expect(sent).toEqual([]);

    await handlers.agent_settled?.({ type: "agent_settled" }, ctx);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(sent[0]?.message.customType).toBe("background-exit");
    expect(sent[0]?.message.content).toContain("2 background tasks finished");
    expect(sent[0]?.message.content).toContain("batch-one");
    expect(sent[0]?.message.content).toContain("batch-two");
    expect(Array.isArray(sent[0]?.message.details)).toBe(true);
  });

  it("keeps the single-task message shape when only one task completes while busy", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("solo-batch-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);

    const task = manager.start('node -e "console.log(\'solo\')"', process.cwd(), sessionId);
    await vi.waitFor(() => expect(manager.get(task.id, sessionId)?.status).toBe("exited"), { timeout: 8000 });
    await settle();
    expect(sent).toEqual([]);

    await handlers.agent_settled?.({ type: "agent_settled" }, ctx);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.content).toContain('state="completed"');
    expect(sent[0]?.message.content).toContain("Exit code: 0");
    expect(sent[0]?.message.content).not.toContain("background tasks finished");
    expect(Array.isArray(sent[0]?.message.details)).toBe(false);
  });

  it("flushes buffered completions before a reload returns", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("reload-completion-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);

    const task = manager.start('node -e "console.log(\'reload-completion\')"', process.cwd(), sessionId);
    await vi.waitFor(() => expect(manager.get(task.id, sessionId)?.status).toBe("exited"), { timeout: 8000 });
    await settle();
    expect(sent).toEqual([]);

    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "reload" }, ctx);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.content).toContain("reload-completion");
  });

  it.each([false, true])("requeues a completion during reload when busy=%s", async (busy) => {
    const pendingKey = Symbol(`test.bt.reload-handoff.${busy}`);
    const oldRuntime = harness({ pendingKey });
    const sessionId = oldRuntime.trackSession("reload-handoff-session");
    const ctx = ctxFor(sessionId);
    await oldRuntime.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    if (busy) await oldRuntime.handlers.agent_start?.({ type: "agent_start" }, ctx);
    let finish!: (result: { exitCode: number }) => void;
    const completion = new Promise<{ exitCode: number }>((resolve) => { finish = resolve; });
    const task = oldRuntime.manager.start('node -e ""', process.cwd(), sessionId, {
      operations: { exec: () => completion },
    });

    await oldRuntime.handlers.session_shutdown?.({ type: "session_shutdown", reason: "reload" }, ctx);
    ctx.ui.setStatus.mockClear();
    finish({ exitCode: 0 });
    await vi.waitFor(() => expect(oldRuntime.manager.get(task.id, sessionId)?.status).toBe("exited"));
    await settle();
    expect(oldRuntime.sent).toEqual([]);
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();

    const newRuntime = harness({
      runtime: oldRuntime.runtime,
      storageDir: oldRuntime.storageDir,
      completionStorageDir: oldRuntime.completionStorageDir,
      pendingKey,
    });
    await newRuntime.handlers.session_start?.({ type: "session_start", reason: "reload" }, ctx);

    await vi.waitFor(() => expect(newRuntime.sent).toHaveLength(1));
    expect(newRuntime.sent[0]?.message.content).toContain(task.id);
    delete (globalThis as unknown as Record<symbol, unknown>)[pendingKey];
  });

  it("retries a completion on the next boundary after sendMessage throws", async () => {
    const runtime = harness();
    const sessionId = runtime.trackSession("send-retry-session");
    const ctx = ctxFor(sessionId);
    await runtime.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    runtime.failNextSend();
    const task = runtime.manager.start('node -e ""', process.cwd(), sessionId, {
      operations: { exec: async () => ({ exitCode: 0 }) },
    });
    await vi.waitFor(() => expect(runtime.manager.get(task.id, sessionId)?.status).toBe("exited"));
    await settle();
    expect(runtime.sent).toHaveLength(0);

    await runtime.handlers.turn_end?.({ type: "turn_end" }, ctx);

    expect(runtime.sent).toHaveLength(1);
    expect(runtime.sent[0]?.message.content).toContain(task.id);
  });

  it("stops a command and reports an output write failure", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("write-error-notice-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));
    manager.start('node -e "setTimeout(() => {}, 200)"', process.cwd(), sessionId);
    const stream = vi.mocked(fs.createWriteStream).mock.results.at(-1)?.value as ReturnType<typeof fs.createWriteStream>;

    stream.destroy(new Error("ENOSPC: simulated disk full"));

    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });
    const content = sent[0]?.message.content ?? "";
    expect(content).toContain('state="failed"');
    expect(content).toContain("Error: output file write failed: ENOSPC: simulated disk full");
    expect(content).not.toContain("Exit code: 0");
  });

  it("restores a pending completion and its log after a process restart", async () => {
    const first = harness();
    const sessionId = first.trackSession("drop-session");
    const ctx = ctxFor(sessionId);
    await first.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await first.handlers.agent_start?.({ type: "agent_start" }, ctx);

    const task = first.manager.start('node -e "console.log(\'drop\')"', process.cwd(), sessionId);
    await vi.waitFor(() => expect(first.manager.get(task.id, sessionId)?.status).toBe("exited"), { timeout: 8000 });
    await settle();

    await first.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
    await first.handlers.agent_settled?.({ type: "agent_settled" }, ctx);

    expect(first.sent).toEqual([]);
    expect(existsSync(task.outputPath)).toBe(true);
    // Simulate a fresh process: brand-new isolated runtime and completion hub pointing at the same dirs.
    const restored = harness({
      storageDir: first.storageDir,
      completionStorageDir: first.completionStorageDir,
    });
    await restored.handlers.session_start?.({}, ctxFor("another-session"));
    await settle();
    expect(restored.sent).toEqual([]);
    expect(existsSync(task.outputPath)).toBe(true);
    await restored.handlers.session_start?.({}, ctx);
    await vi.waitFor(() => expect(restored.sent).toHaveLength(1));
    expect(restored.sent[0]?.message.content).toContain(task.id);
    expect(readFileSync(task.outputPath, "utf8")).toContain("drop");
    await restored.handlers.turn_end?.({}, ctx);
    expect(restored.sent).toHaveLength(1);
    rmSync(task.outputPath, { force: true });
  });

  it("kills a task with no lifetime when the session ends (no zombie process)", async () => {
    const { handlers, manager, storageDir, trackSession } = harness();
    const probe = join(storageDir, `bt-shutdown-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    const sessionId = trackSession("shutdown-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    const task = manager.start(`sleep 5; echo alive > ${JSON.stringify(probe)}`, process.cwd(), sessionId);

    await handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 1000));

    expect(existsSync(probe)).toBe(false);
    expect(manager.get(task.id, sessionId)).toBeNull();
  });

  it("bounds a completion batch and settled history while preserving running and pending work", async () => {
    const { sent, handlers, runtime, manager, trackSession } = harness();
    const sessionId = trackSession("bounded-history-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);
    const operations = {
      exec: async (_command: string, _cwd: string, options: { onData: (data: Buffer) => void }) => {
        options.onData(Buffer.alloc(4500, "x"));
        return { exitCode: 0 };
      },
    };
    const running = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), sessionId);
    const finished = Array.from({ length: 101 }, () => manager.start('node -e ""', process.cwd(), sessionId, { operations }));

    await vi.waitFor(() => expect(manager.pendingNotifications(sessionId)).toHaveLength(101), { timeout: 8000 });
    expect(manager.get(finished[0]!.id, sessionId)).not.toBeNull();

    await handlers.agent_settled?.({ type: "agent_settled" }, ctx);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.content?.length).toBeLessThanOrEqual(50_000);
    // Summary details are the per-task records, never the output tails.
    expect(sent[0]?.message.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: expect.any(String),
          parentSessionId: sessionId,
          outputPath: expect.any(String),
        }),
      ]),
    );
    expect(JSON.stringify(sent[0]?.message.details)).not.toContain("xxxx");
    expect(manager.list(sessionId)).toHaveLength(101);
    expect(manager.get(running.id, sessionId)?.status).toBe("running");
    const evicted = finished.find((task) => manager.get(task.id, sessionId) === null);
    expect(evicted).toBeDefined();
    await settle();
    expect(readFileSync(evicted!.outputPath, "utf8")).toContain("x");
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    utimesSync(evicted!.outputPath, old / 1000, old / 1000);
    runtime.sweepOrphanLogs();
    expect(readFileSync(evicted!.outputPath, "utf8")).toContain("x");
    await manager.clearSession(sessionId);
    expect(existsSync(evicted!.outputPath)).toBe(false);
  });

  it("keeps the most recently settled tasks rather than the most recently started", async () => {
    const { handlers, manager, trackSession } = harness();
    const sessionId = trackSession("settled-order-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);
    let finishLong!: (result: { exitCode: number }) => void;
    const longCompletion = new Promise<{ exitCode: number }>((resolve) => { finishLong = resolve; });
    const long = manager.start('node -e "long"', process.cwd(), sessionId, { operations: { exec: () => longCompletion } });
    const operations = { exec: async () => ({ exitCode: 0 }) };
    const shorts = Array.from({ length: 100 }, () => manager.start('node -e "short"', process.cwd(), sessionId, { operations }));
    await vi.waitFor(() => expect(manager.pendingNotifications(sessionId)).toHaveLength(100), { timeout: 8000 });
    finishLong({ exitCode: 0 });
    await vi.waitFor(() => expect(manager.pendingNotifications(sessionId)).toHaveLength(101), { timeout: 8000 });

    await handlers.agent_settled?.({ type: "agent_settled" }, ctx);

    expect(manager.get(long.id, sessionId)).not.toBeNull();
    expect(manager.list(sessionId)).toHaveLength(100);
    expect(shorts.some((task) => manager.get(task.id, sessionId) === null)).toBe(true);
  });

  it("chunks an oversized summary without dropping task ids or paths", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("summary-chunks-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);
    const operations = { exec: async () => ({ exitCode: 0 }) };
    const finished = Array.from({ length: 600 }, () => manager.start('node -e ""', process.cwd(), sessionId, { operations }));
    await vi.waitFor(() => expect(manager.list(sessionId).filter((task) => task.status !== "running")).toHaveLength(600), { timeout: 20_000 });
    // Closing 600 output streams can lag the status change on Windows; wait for the
    // notification queue instead of a fixed delay so the settle flush is deterministic.
    await vi.waitFor(() => expect(manager.pendingNotifications(sessionId)).toHaveLength(600), { timeout: 20_000 });

    await handlers.agent_settled?.({ type: "agent_settled" }, ctx);

    expect(sent.length).toBeGreaterThan(1);
    const content = sent.map((notice) => notice.message.content ?? "").join("\n");
    for (const notice of sent) expect(notice.message.content?.length).toBeLessThanOrEqual(50_000);
    for (const task of finished) {
      expect(content).toContain(task.id);
      expect(content).toContain(task.outputPath);
    }
  }, 30_000);

  it("bounds a summary details error as well as its visible content", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("summary-error-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    manager.start('node -e ""', process.cwd(), sessionId, {
      operations: { exec: async () => { throw new Error("E".repeat(100_000)); } },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    const details = sent[0]?.message.details as { error?: string };
    expect(sent[0]?.message.content?.length).toBeLessThanOrEqual(50_000);
    expect(details.error?.length).toBeLessThan(1000);
  });

  it("wraps the completion notice in a shell tag with a bounded output tail", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("notice-format-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));

    manager.start(
      `node -e "for (let i=0;i<200;i++) console.log('line-'+i+'-'+'x'.repeat(30))"`,
      process.cwd(),
      sessionId,
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });

    const content = sent[0]?.message.content ?? "";
    expect(content).toMatch(/^<shell id="bg_[0-9a-f]+" state="completed" command="/);
    expect(content).toContain("line-199");
    expect(content).toContain("[earlier output omitted]");
    expect(content).toContain("Exit code: 0");
    expect(content).toContain("</shell>");
  });

  it("flushes a completion at turn_end while the agent is still busy", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("turn-end-session");
    const ctx = ctxFor(sessionId);
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
    await handlers.agent_start?.({ type: "agent_start" }, ctx);

    manager.start('node -e "console.log(\'turn-end\')"', process.cwd(), sessionId);
    await vi.waitFor(() => {
      const task = manager.list(sessionId)[0];
      expect(task?.status).toBe("exited");
    }, { timeout: 8000 });
    await settle();
    expect(sent).toEqual([]);

    await handlers.turn_end?.({ type: "turn_end" }, ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.content).toContain("turn-end");
    expect(sent[0]?.options).toEqual({ deliverAs: "steer", triggerTurn: true });
  });

  it("does not leak ANSI or drop the first line without a truncation marker", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("tail-format-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));

    manager.start(
      `node -e "let o=[...Array(51)].map((_,i)=>'row'+i).join('\\n'); process.stdout.write('\\x1b[31m'+o+'\\x1b[0m')"`,
      process.cwd(),
      sessionId,
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });

    const content = sent[0]?.message.content ?? "";
    expect(content).toContain("row50");
    expect(content).toContain("[earlier output omitted]");
    expect(content).not.toContain("row0");
    expect(content).not.toContain("\u001b");
  });

  it("strips OSC hyperlinks and window titles from the notification", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("osc-notice-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));
    const task = manager.start("unused", process.cwd(), sessionId, {
      operations: { exec: async (_command, _cwd, { onData }) => {
        onData(Buffer.from("\x1b]0;HIDDEN-TITLE\x07\x1b]8;;https://hidden.invalid\x07visible\x1b]8;;\x07"));
        return { exitCode: 0 };
      } },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.message.content).toContain("visible");
    expect(sent[0]?.message.content).not.toContain("HIDDEN-TITLE");
    expect(sent[0]?.message.content).not.toContain("hidden.invalid");
    expect(readFileSync(task.outputPath, "utf8")).toContain("HIDDEN-TITLE");
  });

  it("reports a non-zero exit code and a timed-out lifetime in the notice", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("notice-status-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));

    manager.start('node -e "process.exit(3)"', process.cwd(), sessionId);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });
    expect(sent[0]?.message.content).toContain("Exit code: 3");

    sent.length = 0;
    manager.start("sleep 30", process.cwd(), sessionId, { timeoutSeconds: 1 });
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });
    const content = sent[0]?.message.content ?? "";
    expect(content).toContain('state="timed_out"');
    expect(content).toContain("Timed out after 1 seconds");
    expect(content).toContain("Do not start another copy");
  });

  it("flushes pending completions for the newly active session on session_switch", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionA = trackSession("switch-from-session");
    const sessionB = trackSession("switch-to-session");
    const setStatus = vi.fn();
    const ctxA = ctxFor(sessionA, setStatus);
    const ctxB = ctxFor(sessionB, setStatus);

    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxA);
    const taskB = manager.start('node -e "console.log(\'for-session-b\')"', process.cwd(), sessionB, {
      operations: { exec: async (_cmd, _cwd, { onData }) => { onData(Buffer.from("for-session-b")); return { exitCode: 0 }; } },
    });
    const taskA = manager.start('node -e "console.log(\'for-session-a\')"', process.cwd(), sessionA, {
      operations: { exec: async () => ({ exitCode: 0 }) },
    });
    await vi.waitFor(() => {
      expect(manager.get(taskB.id, sessionB)?.status).toBe("exited");
      expect(manager.get(taskA.id, sessionA)?.status).toBe("exited");
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.message.content).toContain(taskA.id);
    sent.length = 0;

    await handlers.session_switch?.({ type: "session_switch", reason: "resume" }, ctxB);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.message.content).toContain(taskB.id);
    expect(sent[0]?.message.content).toContain("for-session-b");
    expect(sent[0]?.options).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(setStatus).toHaveBeenLastCalledWith("background-terminal", undefined);
  });

  it("sends a killed notice when background_kill stops a task", async () => {
    const { sent, handlers, manager, trackSession } = harness();
    const sessionId = trackSession("killed-notice-session");
    await handlers.session_start?.({ type: "session_start", reason: "startup" }, ctxFor(sessionId));

    const task = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), sessionId);
    expect(manager.kill(task.id, sessionId)).toBe(true);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8000 });

    const content = sent[0]?.message.content ?? "";
    expect(sent[0]?.message.customType).toBe("background-exit");
    expect(content).toContain('state="killed"');
    expect(content).toContain("The task was stopped.");
    expect(content).toContain("</shell>");
  });

  it("preserves default global-key pending completions across /reload", async () => {
    const sessionId = "default-global-reload-session";
    const ctx = ctxFor(sessionId);
    try {
      const first = createExtensionHarness(registerBackgroundTerminal);
      await first.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
      let finish!: (result: { exitCode: number }) => void;
      const completion = new Promise<{ exitCode: number }>((resolve) => { finish = resolve; });
      const task = defaultManager.start('node -e ""', process.cwd(), sessionId, {
        operations: { exec: () => completion },
      });

      await first.handlers.session_shutdown?.({ type: "session_shutdown", reason: "reload" }, ctx);
      finish({ exitCode: 0 });
      await vi.waitFor(() => expect(defaultManager.get(task.id, sessionId)?.status).toBe("exited"));
      await settle();
      expect(first.sent).toEqual([]);

      const second = createExtensionHarness(registerBackgroundTerminal);
      await second.handlers.session_start?.({ type: "session_start", reason: "reload" }, ctx);
      await vi.waitFor(() => expect(second.sent).toHaveLength(1));
      expect(second.sent[0]?.message.content).toContain(task.id);
    } finally {
      await defaultManager.clearSession(sessionId);
    }
  });
});
