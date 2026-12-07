import { mkdirSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { manager, sweepOrphanLogs } from "./background-terminal.js";
import { removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

// The sweep runs against a real directory on disk; the files it deletes there ARE the orphans this
// feature exists to clean, so exercising the real path is the point. That directory is this file's own
// (isolatedTmpdir), so a parallel test file can never delete these fixtures.
const DIR = join(tmpdir(), "background-terminal");
const created: string[] = [];

function track(path: string): string {
  created.push(path);
  return path;
}

function makeLog(name: string, mtimeDaysAgo = 0): string {
  mkdirSync(DIR, { recursive: true });
  const path = track(join(DIR, name));
  writeFileSync(path, "x");
  if (mtimeDaysAgo > 0) {
    const stale = new Date(Date.now() - mtimeDaysAgo * 24 * 60 * 60 * 1000);
    utimesSync(path, stale, stale);
  }
  return path;
}

afterEach(() => {
  for (const path of created.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});

describe("sweepOrphanLogs", () => {
  it("deletes bg_*.log files older than 7 days and keeps fresh ones", () => {
    const oldPath = makeLog("bg_old1234.log", 8);
    const freshPath = makeLog("bg_fresh5678.log");

    sweepOrphanLogs();

    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
  });

  it("skips output files owned by live tasks in this process, even when their mtime is stale", async () => {
    mkdirSync(DIR, { recursive: true });
    const task = manager.start("sleep 60", process.cwd(), "sweep-live-session");
    track(task.outputPath);
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(task.outputPath, stale, stale);

    sweepOrphanLogs();

    expect(existsSync(task.outputPath)).toBe(true);
    manager.kill(task.id, "sweep-live-session");
    await manager.clearSession("sweep-live-session");
  });

  it("keeps a stale log while another live Pi owns its journal", () => {
    const id = "bg_abcdefabcdefabcd";
    const journalPath = track(join(DIR, `${id}.journal.json`));
    writeFileSync(journalPath, JSON.stringify({ taskId: id, ownerPid: process.pid, startedAt: Date.now() }));
    const outputPath = makeLog(`${id}.log`, 8);

    sweepOrphanLogs();

    expect(existsSync(outputPath)).toBe(true);
  });

  it("ignores files that do not match the bg_*.log pattern", () => {
    const stranger = makeLog("not-a-bg-file.log", 2);

    sweepOrphanLogs();

    expect(existsSync(stranger)).toBe(true);
  });

  it("is fail-soft: an unremovable entry (e.g. a directory named like a log) never propagates", () => {
    const awkward = track(join(DIR, "bg_dirlike.log"));
    mkdirSync(awkward, { recursive: true });
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(awkward, stale, stale);

    expect(() => sweepOrphanLogs()).not.toThrow();
  });
});
