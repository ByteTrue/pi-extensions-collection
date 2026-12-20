import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";

// The sweep runs against a real per-test directory injected through storageDir; the files it
// deletes there ARE the orphans this feature exists to clean, so exercising the real path is the
// point without mocking node:os or touching the shared temp directory.
let dir: string;
let runtime: BackgroundTerminalRuntime;

function makeLog(name: string, mtimeDaysAgo = 0): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, "x");
  if (mtimeDaysAgo > 0) {
    const stale = new Date(Date.now() - mtimeDaysAgo * 24 * 60 * 60 * 1000);
    utimesSync(path, stale, stale);
  }
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bt-sweep-"));
  runtime = createBackgroundTerminalRuntime({ storageDir: dir });
});

afterEach(async () => {
  await runtime.manager.clearSession("sweep-live-session");
  rmSync(dir, { force: true, recursive: true });
});

describe("sweepOrphanLogs", () => {
  it("deletes bg_*.log files older than 7 days and keeps fresh ones", () => {
    const oldPath = makeLog("bg_old1234.log", 8);
    const freshPath = makeLog("bg_fresh5678.log");

    runtime.sweepOrphanLogs();

    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
  });

  it("skips output files owned by live tasks in this process, even when their mtime is stale", async () => {
    mkdirSync(dir, { recursive: true });
    const task = runtime.manager.start("sleep 60", process.cwd(), "sweep-live-session");
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(task.outputPath, stale, stale);

    runtime.sweepOrphanLogs();

    expect(existsSync(task.outputPath)).toBe(true);
    runtime.manager.kill(task.id, "sweep-live-session");
  });

  it("keeps a stale log while another live Pi owns its journal", () => {
    const id = "bg_abcdefabcdefabcd";
    const journalPath = join(dir, `${id}.journal.json`);
    writeFileSync(journalPath, JSON.stringify({ taskId: id, ownerPid: process.pid, startedAt: Date.now() }));
    const outputPath = makeLog(`${id}.log`, 8);

    runtime.sweepOrphanLogs();

    expect(existsSync(outputPath)).toBe(true);
  });

  it("ignores files that do not match the bg_*.log pattern", () => {
    const stranger = makeLog("not-a-bg-file.log", 2);

    runtime.sweepOrphanLogs();

    expect(existsSync(stranger)).toBe(true);
  });

  it("is fail-soft: an unremovable entry (e.g. a directory named like a log) never propagates", () => {
    const awkward = join(dir, "bg_dirlike.log");
    mkdirSync(awkward, { recursive: true });
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(awkward, stale, stale);

    expect(() => runtime.sweepOrphanLogs()).not.toThrow();
  });
});
