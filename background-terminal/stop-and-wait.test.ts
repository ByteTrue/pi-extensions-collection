import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BackgroundManager } from "./runtime.js";

it("rejects an unconfirmed stop at the deadline without losing track of the task", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "bt-stop-and-wait-"));
  const manager = new BackgroundManager({ storageDir });
  const sessionId = "stop-and-wait";
  let signal: AbortSignal | undefined;
  let finish!: (error: Error) => void;
  const completion = new Promise<{ exitCode: number }>((_resolve, reject) => { finish = reject; });
  const task = manager.start("stalled command", process.cwd(), sessionId, {
    operations: { exec: (_command, _cwd, options) => {
      signal = options.signal;
      return completion;
    } },
  });

  await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 8000 });
  vi.useFakeTimers();
  try {
    const onSuccess = vi.fn();
    const onError = vi.fn();
    void manager.stopAndWait(task.id, sessionId).then(onSuccess, onError);

    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onError).toHaveBeenCalledWith(new Error("Background command termination could not be confirmed."));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(manager.get(task.id, sessionId)?.status).toBe("running");
  } finally {
    vi.useRealTimers();
    finish(new Error("aborted"));
    await manager.clearSession(sessionId);
    rmSync(storageDir, { recursive: true, force: true });
  }
});

it("keeps an unconfirmed session task tracked until it actually settles", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "bt-stop-and-wait-"));
  const manager = new BackgroundManager({ storageDir });
  const sessionId = "stop-and-wait-unconfirmed";
  let signal: AbortSignal | undefined;
  let rejectExec!: (error: Error) => void;
  const completion = new Promise<{ exitCode: number }>((_resolve, reject) => { rejectExec = reject; });
  const task = manager.start("stalled command", process.cwd(), sessionId, {
    operations: { exec: (_command, _cwd, options) => {
      signal = options.signal;
      return completion;
    } },
  });

  await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 8000 });
  vi.useFakeTimers();
  try {
    const clearing = manager.clearSession(sessionId, true);
    await vi.advanceTimersByTimeAsync(5_000);
    await clearing;

    // The kill could not be confirmed: the task stays tracked (not forgotten) while the
    // session is gone, and its metadata survives for the next retry/reaper pass.
    expect(signal?.aborted).toBe(true);
    expect(manager.get(task.id, sessionId)?.status).toBe("running");

    rejectExec(new Error("aborted"));
    vi.useRealTimers();
    await vi.waitFor(() => expect(manager.get(task.id, sessionId)).toBeNull(), { timeout: 2000 });
  } finally {
    vi.useRealTimers();
    rejectExec(new Error("aborted"));
    await manager.clearSession(sessionId);
    rmSync(storageDir, { recursive: true, force: true });
  }
});
