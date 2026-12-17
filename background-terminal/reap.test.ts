import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { manager, reapOrphans, sweepOrphanLogs } from "./background-terminal.js";
import { removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const SESSION = "reap-test-session";
const DIR = join(tmpdir(), "background-terminal");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("reapOrphans", () => {
  it.each(["", "exec "])("kills a real orphan process tree with prefix %s, removes its journal and keeps the log", async (prefix) => {
    const task = manager.start(prefix + 'node -e "console.log(process.pid); setInterval(() => {}, 1000)"', process.cwd(), SESSION);
    const journalPath = join(DIR, task.id + ".journal.json");
    try {
      await vi.waitFor(() => expect(manager.get(task.id, SESSION)?.tail.trim()).toMatch(/^\d+$/), { timeout: 8000 });
      const childPid = Number(manager.get(task.id, SESSION)!.tail.trim());
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { pidPath: string };
      const pid = Number(readFileSync(journal.pidPath, "utf8"));
      expect(alive(pid)).toBe(true);
      expect(alive(childPid)).toBe(true);

      writeFileSync(journalPath, JSON.stringify({ ...journal, ownerPid: 999_999 }));
      await reapOrphans();

      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 8000 });
      await vi.waitFor(() => expect(alive(childPid)).toBe(false), { timeout: 8000 });
      expect(existsSync(journalPath)).toBe(false);
      // The log is the only record of what the command printed, and the notice that reports
      // the kill points at it; sweepOrphanLogs collects it on its 7-day rule.
      expect(existsSync(task.outputPath)).toBe(true);
    } finally {
      await manager.clearSession(SESSION);
    }
  });

  it("records process identity before a long-running shell prefix", async () => {
    const task = manager.start("echo unreachable", process.cwd(), SESSION, {
      commandPrefix: 'node -e "console.log(process.pid); setInterval(() => {}, 1000)"',
    });
    try {
      await vi.waitFor(() => expect(manager.get(task.id, SESSION)?.tail.trim()).toMatch(/^\d+$/), { timeout: 8000 });
      expect(existsSync(join(DIR, task.id + ".pid"))).toBe(true);
    } finally {
      await manager.clearSession(SESSION);
    }
  });

  it("retains metadata and output when the process cannot be killed", async () => {
    const task = manager.start("sleep 30", process.cwd(), SESSION);
    const journalPath = join(DIR, task.id + ".journal.json");
    const originalExec = vi.mocked(execFile).getMockImplementation()!;
    const originalKill = process.kill;
    const kill = vi.spyOn(process, "kill");
    try {
      await vi.waitFor(() => expect(existsSync(join(DIR, task.id + ".pid"))).toBe(true), { timeout: 8000 });
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { pidPath: string };
      const pid = Number(readFileSync(journal.pidPath, "utf8"));
      writeFileSync(journalPath, JSON.stringify({ ...journal, ownerPid: 999_999 }));
      vi.mocked(execFile).mockImplementation((file, ...args) => {
        if (/taskkill(?:\.exe)?$/i.test(String(file))) throw new Error("EACCES: simulated kill failure");
        return originalExec(file, ...args);
      });
      kill.mockImplementation((target, signal) => {
        if (Math.abs(target) === pid && signal !== 0) throw new Error("EPERM: simulated kill failure");
        return originalKill(target, signal);
      });

      await reapOrphans();

      expect(alive(pid)).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(task.outputPath)).toBe(true);
    } finally {
      kill.mockRestore();
      vi.mocked(execFile).mockImplementation(originalExec);
      await manager.clearSession(SESSION);
    }
  });

  it("reports a reaped orphan to the session that started it", async () => {
    // Without this the parent finishes its turn believing a notice will arrive, and none ever
    // does: the owner process died, so nothing is left to send it.
    const id = "bg_0123456789abcdea";
    const journalPath = join(DIR, `${id}.journal.json`);
    const outputPath = join(DIR, `${id}.log`);
    const seen: { id: string; parentSessionId: string; status: string; error?: string; lineCount: number; tail: string }[] = [];
    try {
      writeFileSync(outputPath, "line one\nline two\nline three\n");
      writeFileSync(
        join(DIR, `${id}.pid`),
        "",
      );
      writeFileSync(
        journalPath,
        JSON.stringify({
          taskId: id,
          ownerPid: 999_999,
          command: "npm test",
          outputPath,
          pidPath: join(DIR, `${id}.pid`),
          startedAt: Date.now() - 60_000,
          parentSessionId: "reap-orphan-parent",
          cwd: process.cwd(),
        }),
      );

      await reapOrphans((task) => {
        seen.push({
          id: task.id,
          parentSessionId: task.parentSessionId,
          status: task.status,
          error: task.error,
          lineCount: task.lineCount,
          tail: task.tail,
        });
        return true;
      });

      expect(seen).toEqual([
        {
          id,
          parentSessionId: "reap-orphan-parent",
          status: "killed",
          error: expect.stringContaining("exited before the command finished"),
          // The card must describe the log the task left, not zero it out: "(no output)" for a
          // command that printed three lines is a wrong answer, not a missing one.
          lineCount: 3,
          tail: "line one\nline two\nline three",
        },
      ]);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(outputPath)).toBe(true);
    } finally {
      for (const path of [journalPath, outputPath, join(DIR, `${id}.pid`)]) rmSync(path, { force: true });
    }
  });

  it("keeps the log a reaped orphan's notice points at", async () => {
    // The log is swept on age. A reaped task is by definition old, so without touching it the
    // notice would arrive with a path that had just been deleted.
    const id = "bg_0123456789abcdeb";
    const journalPath = join(DIR, `${id}.journal.json`);
    const outputPath = join(DIR, `${id}.log`);
    try {
      writeFileSync(outputPath, "evidence\n");
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      utimesSync(outputPath, old, old);
      writeFileSync(join(DIR, `${id}.pid`), "");
      writeFileSync(
        journalPath,
        JSON.stringify({
          taskId: id,
          ownerPid: 999_999,
          command: "npm test",
          outputPath,
          pidPath: join(DIR, `${id}.pid`),
          startedAt: Date.now() - 60_000,
          parentSessionId: "reap-orphan-parent",
        }),
      );

      await reapOrphans(() => true);

      sweepOrphanLogs();
      expect(existsSync(outputPath)).toBe(true);
    } finally {
      for (const path of [journalPath, outputPath, join(DIR, `${id}.pid`)]) rmSync(path, { force: true });
    }
  });

  it("survives a log it cannot stat, and one it cannot delete", () => {
    // Both are races with another process or a hostile fixture: a dangling symlink (or NTFS
    // junction on Windows, which needs no symlink privilege) makes statSync throw, and an aged
    // non-empty directory makes rmSync throw. Neither may abort the sweep.
    mkdirSync(DIR, { recursive: true });
    const dangling = join(DIR, "bg_0123456789abcdf0.log");
    const directoryLog = join(DIR, "bg_0123456789abcdf1.log");
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    try {
      symlinkSync(join(DIR, "gone-target"), dangling, process.platform === "win32" ? "junction" : undefined);
      mkdirSync(directoryLog);
      writeFileSync(join(directoryLog, "inside"), "x");
      utimesSync(directoryLog, old, old);

      expect(() => sweepOrphanLogs()).not.toThrow();
      expect(existsSync(directoryLog)).toBe(true);
    } finally {
      rmSync(dangling, { recursive: true, force: true });
      rmSync(directoryLog, { recursive: true, force: true });
    }
  });

  it("reports an orphan whose log is already gone instead of failing", async () => {
    const id = "bg_0123456789abcdf2";
    const journalPath = join(DIR, `${id}.journal.json`);
    const outputPath = join(DIR, `${id}.log`);
    const seen: { lineCount: number; tail: string; error?: string }[] = [];
    try {
      writeFileSync(join(DIR, `${id}.pid`), "");
      writeFileSync(
        journalPath,
        JSON.stringify({
          taskId: id,
          ownerPid: 999_999,
          command: "npm test",
          outputPath,
          pidPath: join(DIR, `${id}.pid`),
          startedAt: Date.now() - 60_000,
          parentSessionId: "reap-orphan-parent",
        }),
      );

      await reapOrphans((task) => {
        seen.push({ lineCount: task.lineCount, tail: task.tail, error: task.error });
        return true;
      });

      expect(seen).toEqual([
        { lineCount: 0, tail: "", error: expect.stringContaining("output log is gone") },
      ]);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      for (const path of [journalPath, outputPath, join(DIR, `${id}.pid`)]) rmSync(path, { force: true });
    }
  });

  it("skips a journal it cannot parse instead of reaping a stranger", async () => {
    const id = "bg_0123456789abcdf3";
    const journalPath = join(DIR, `${id}.journal.json`);
    const seen: string[] = [];
    try {
      writeFileSync(journalPath, "{ truncated");
      await reapOrphans((task) => {
        seen.push(task.id);
        return true;
      });
      expect(seen).toEqual([]);
    } finally {
      rmSync(journalPath, { force: true });
    }
  });

  it("does not let an unreadable journal shield its log forever", () => {
    // Nothing can ever reap a journal that cannot be parsed, so treating it as a live owner hides
    // the log from the sweep for good.
    const id = "bg_0123456789abcdec";
    const journalPath = join(DIR, `${id}.journal.json`);
    const outputPath = join(DIR, `${id}.log`);
    try {
      writeFileSync(outputPath, "orphaned\n");
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      utimesSync(outputPath, old, old);
      writeFileSync(journalPath, "{ not json");

      sweepOrphanLogs();

      expect(existsSync(outputPath)).toBe(false);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      for (const path of [journalPath, outputPath]) rmSync(path, { force: true });
    }
  });

  it("keeps the journal when the notice could not be written", async () => {
    // Dropping the journal without a durable notice loses the report for good: nothing else
    // knows that task existed.
    const id = "bg_0123456789abcdff";
    const journalPath = join(DIR, `${id}.journal.json`);
    try {
      writeFileSync(join(DIR, `${id}.pid`), "");
      writeFileSync(
        journalPath,
        JSON.stringify({
          taskId: id,
          ownerPid: 999_999,
          command: "npm test",
          outputPath: join(DIR, `${id}.log`),
          pidPath: join(DIR, `${id}.pid`),
          startedAt: Date.now() - 60_000,
          parentSessionId: "reap-orphan-parent",
        }),
      );

      await reapOrphans(() => false);

      expect(existsSync(journalPath)).toBe(true);
    } finally {
      for (const path of [journalPath, join(DIR, `${id}.pid`), join(DIR, `${id}.log`)]) rmSync(path, { force: true });
    }
  });

  it("keeps a fresh journal while the wrapper has not written its PID yet", async () => {
    const id = "bg_0123456789abcdef";
    const journalPath = join(DIR, `${id}.journal.json`);
    const outputPath = join(DIR, `${id}.log`);
    const journal = {
      taskId: id,
      ownerPid: 999_999,
      command: "sleep 30",
      outputPath,
      pidPath: join(DIR, `${id}.pid`),
      startedAt: Date.now(),
    };
    try {
      writeFileSync(outputPath, "");
      writeFileSync(journalPath, JSON.stringify(journal));

      await reapOrphans();

      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(outputPath)).toBe(true);

      writeFileSync(journalPath, JSON.stringify({ ...journal, startedAt: Date.now() - 11_000 }));
      await reapOrphans();
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(outputPath)).toBe(true);
    } finally {
      for (const path of [journalPath, outputPath, journal.pidPath]) rmSync(path, { force: true });
    }
  });

  it("treats a live owner pid with a different start time as reused and reaps its task", async () => {
    const task = manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), SESSION);
    const journalPath = join(DIR, task.id + ".journal.json");
    try {
      await vi.waitFor(() => expect(manager.get(task.id, SESSION)?.tail).toBeDefined(), { timeout: 8000 });
      await vi.waitFor(() => expect(existsSync(join(DIR, task.id + ".pid"))).toBe(true), { timeout: 8000 });
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      const pid = Number(readFileSync(String(journal.pidPath), "utf8"));
      expect(alive(pid)).toBe(true);

      writeFileSync(journalPath, JSON.stringify({ ...journal, ownerPid: process.pid, ownerStartMs: 1, childStartMs: undefined }));
      const seen: string[] = [];
      await reapOrphans((orphan) => { seen.push(orphan.id); return true; });

      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 8000 });
      expect(seen).toEqual([task.id]);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      await manager.clearSession(SESSION);
      rmSync(journalPath, { force: true });
    }
  });

  it("does not kill an unrelated process when a dead task's child pid was reused", async () => {
    const id = "bg_0123456789abcd01";
    const journalPath = join(DIR, `${id}.journal.json`);
    const pidPath = join(DIR, `${id}.pid`);
    const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: process.platform !== "win32",
      stdio: "ignore",
      windowsHide: true,
    });
    const strangerPid = stranger.pid!;
    try {
      writeFileSync(pidPath, `${strangerPid}\n`);
      writeFileSync(
        journalPath,
        JSON.stringify({
          taskId: id,
          ownerPid: 999_999,
          command: "sleep 30",
          outputPath: join(DIR, `${id}.log`),
          pidPath,
          startedAt: Date.now() - 60_000,
          childStartMs: 1,
        }),
      );

      await reapOrphans(() => true);

      expect(alive(strangerPid)).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      try { process.kill(strangerPid, "SIGKILL"); } catch {}
      for (const path of [journalPath, pidPath, join(DIR, `${id}.log`)]) rmSync(path, { force: true });
    }
  });
});
