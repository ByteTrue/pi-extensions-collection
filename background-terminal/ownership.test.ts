import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { killBackgroundTasksOwnedBy, killBackgroundTasksOwnedBySync, updateBackgroundJournalIdentity } from "../shared/background-journals.js";
import { isProcessAlive, killProcessTree } from "../shared/process-tree.js";

const dirs: string[] = [];
const pids: number[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "background-journals-"));
  dirs.push(dir);
  return dir;
}

function spawnSleeper(): { pid: number; child: ReturnType<typeof spawn> } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: process.platform !== "win32",
    stdio: "ignore",
    windowsHide: true,
  });
  const pid = child.pid!;
  pids.push(pid);
  return { pid, child };
}

function writeTask(dir: string, id: string, ownerPid: number, pid: number): { journalPath: string; pidPath: string; logPath: string } {
  mkdirSync(dir, { recursive: true });
  const journalPath = join(dir, id + ".journal.json");
  const pidPath = join(dir, id + ".pid");
  const logPath = join(dir, id + ".log");
  writeFileSync(logPath, "output\n");
  writeFileSync(pidPath, `${pid}\n`);
  writeFileSync(
    journalPath,
    JSON.stringify({
      taskId: id,
      ownerPid,
      command: "node sleeper",
      outputPath: logPath,
      pidPath,
      startedAt: Date.now(),
      parentSessionId: "child-session",
    }),
  );
  return { journalPath, pidPath, logPath };
}

afterEach(async () => {
  for (const pid of pids.splice(0)) await killProcessTree(pid).catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("killBackgroundTasksOwnedBy", () => {
  it("kills only the Background Tasks owned by the given child pid and keeps their logs", async () => {
    const dir = makeDir();
    const owned = spawnSleeper();
    const other = spawnSleeper();
    const ownedTask = writeTask(dir, "bg_aaaaaaaaaaaaaaaa", 424242, owned.pid);
    const otherTask = writeTask(dir, "bg_bbbbbbbbbbbbbbbb", 434343, other.pid);
    try {
      expect(isProcessAlive(owned.pid)).toBe(true);
      expect(isProcessAlive(other.pid)).toBe(true);

      const result = await killBackgroundTasksOwnedBy(424242, { dir });

      expect(result).toEqual({ killed: 1, pending: 0 });
      await vi.waitFor(() => expect(isProcessAlive(owned.pid)).toBe(false), { timeout: 8000 });
      expect(existsSync(ownedTask.journalPath)).toBe(false);
      expect(existsSync(ownedTask.pidPath)).toBe(false);
      // The log stays for the notice / seven-day sweep.
      expect(existsSync(ownedTask.logPath)).toBe(true);

      expect(isProcessAlive(other.pid)).toBe(true);
      expect(existsSync(otherTask.journalPath)).toBe(true);
    } finally {
      await killProcessTree(owned.pid).catch(() => undefined);
      await killProcessTree(other.pid).catch(() => undefined);
    }
  });

  it("keeps the journal when the kill is not confirmed so a later pass retries", async () => {
    const dir = makeDir();
    const sleeper = spawnSleeper();
    const task = writeTask(dir, "bg_cccccccccccccccc", 515151, sleeper.pid);
    try {
      const failed = await killBackgroundTasksOwnedBy(515151, { dir, killTree: async () => false });

      expect(failed).toEqual({ killed: 0, pending: 1 });
      expect(isProcessAlive(sleeper.pid)).toBe(true);
      expect(existsSync(task.journalPath)).toBe(true);
      expect(existsSync(task.pidPath)).toBe(true);

      const retried = await killBackgroundTasksOwnedBy(515151, { dir });
      expect(retried).toEqual({ killed: 1, pending: 0 });
      await vi.waitFor(() => expect(isProcessAlive(sleeper.pid)).toBe(false), { timeout: 8000 });
      expect(existsSync(task.journalPath)).toBe(false);
    } finally {
      await killProcessTree(sleeper.pid).catch(() => undefined);
    }
  });

  it("signals owned tasks synchronously on exit and leaves the journal for the next reaper", async () => {
    const dir = makeDir();
    const sleeper = spawnSleeper();
    const task = writeTask(dir, "bg_dddddddddddddddd", 616161, sleeper.pid);
    try {
      expect(killBackgroundTasksOwnedBySync(616161, { dir })).toBe(1);
      await vi.waitFor(() => expect(isProcessAlive(sleeper.pid)).toBe(false), { timeout: 8000 });
      // No confirmation during exit: the journal stays so the next start cleans it up.
      expect(existsSync(task.journalPath)).toBe(true);
      expect(existsSync(task.pidPath)).toBe(true);
    } finally {
      await killProcessTree(sleeper.pid).catch(() => undefined);
    }
  });

  it("updates journal identity atomically and ignores a journal that was already reaped", () => {
    const dir = makeDir();
    const task = writeTask(dir, "bg_eeeeeeeeeeeeeeee", 717171, 123);
    updateBackgroundJournalIdentity(task.journalPath, { ownerStartMs: 1111, childStartMs: 2222 });
    const updated = JSON.parse(readFileSync(task.journalPath, "utf8")) as Record<string, unknown>;
    expect(updated).toMatchObject({ ownerStartMs: 1111, childStartMs: 2222 });
    expect(existsSync(task.journalPath + ".tmp-0000")).toBe(false);

    const missing = join(dir, "bg_ffffffffffffffff.journal.json");
    expect(() => updateBackgroundJournalIdentity(missing, { childStartMs: 3333 })).not.toThrow();
    expect(existsSync(missing)).toBe(false);
  });
});
