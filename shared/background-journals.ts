import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isProcessAlive,
  killProcessTree,
  killProcessTreeSync,
  createProcessStartMatcher,
  processStartMatchesSync,
  PROCESS_START_TOLERANCE_MS,
} from "./process-tree.js";

export const BACKGROUND_TASK_DIR_NAME = "background-terminal";
export const BACKGROUND_TASK_ID_PATTERN = /^bg_[a-f0-9]{16}$/;
const ORPHAN_STARTUP_GRACE_MS = 10_000;

export interface BackgroundJournalRecord {
  taskId: string;
  ownerPid: number;
  command: string;
  outputPath: string;
  pidPath: string;
  journalPath: string;
  startedAt: number;
  parentSessionId?: string;
  cwd?: string;
  /** Approximate process start times (Unix epoch ms) recorded at spawn, for PID-reuse checks. */
  ownerStartMs?: number;
  childStartMs?: number;
}

export interface KillOwnedBackgroundResult {
  /** Number of process trees confirmed dead and removed. */
  killed: number;
  /** Matching background tasks still alive/unconfirmed and left for a retry. */
  pending: number;
}

export const EMPTY_KILL_RESULT: KillOwnedBackgroundResult = { killed: 0, pending: 0 };

export function backgroundTaskDir(): string {
  return join(tmpdir(), BACKGROUND_TASK_DIR_NAME);
}

/**
 * Reads the journals for Background Tasks under `dir`. Invalid or unreadable journals are skipped:
 * they cannot identify a live owner/process and must not make the caller kill something it cannot
 * attribute.
 */
export function readBackgroundJournals(dir = backgroundTaskDir()): BackgroundJournalRecord[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const records: BackgroundJournalRecord[] = [];
  for (const name of names) {
    if (!name.startsWith("bg_") || !name.endsWith(".journal.json")) continue;
    const journalPath = join(dir, name);
    try {
      const id = name.slice(0, -".journal.json".length);
      if (!BACKGROUND_TASK_ID_PATTERN.test(id)) continue;
      const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as Partial<BackgroundJournalRecord>;
      if (parsed.taskId !== id) continue;
      if (typeof parsed.ownerPid !== "number" || !Number.isSafeInteger(parsed.ownerPid) || parsed.ownerPid <= 0) continue;
      records.push({
        taskId: id,
        ownerPid: parsed.ownerPid,
        command: typeof parsed.command === "string" ? parsed.command : "",
        outputPath: join(dir, `${id}.log`),
        pidPath: join(dir, `${id}.pid`),
        journalPath,
        startedAt: typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0,
        parentSessionId: typeof parsed.parentSessionId === "string" ? parsed.parentSessionId : undefined,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
        ownerStartMs: typeof parsed.ownerStartMs === "number" && Number.isFinite(parsed.ownerStartMs) ? parsed.ownerStartMs : undefined,
        childStartMs: typeof parsed.childStartMs === "number" && Number.isFinite(parsed.childStartMs) ? parsed.childStartMs : undefined,
      });
    } catch {
      // Unreadable journal: skip, the 7-day log sweep still owns the leftover log.
    }
  }
  return records;
}

export function removeBackgroundTaskMeta(task: { pidPath: string; journalPath: string }): void {
  for (const path of [task.journalPath, task.pidPath]) {
    try {
      rmSync(path, { force: true });
    } catch {}
  }
}

export interface KillOwnedBackgroundOptions {
  dir?: string;
  killTree?: (pid: number) => Promise<boolean>;
  /** The owner's recorded start time, when the caller knows it from the spawning journal. */
  ownerStartMs?: number;
}

/**
 * Best-effort synchronous cascade for a process `exit` hook. POSIX signals the process group
 * synchronously; Windows spawns a detached taskkill per tree. Signal delivery cannot be confirmed
 * during `exit`, so the journal is left for the next-start reaper to confirm/retry. Returns the
 * number of process trees signalled.
 */
export function killBackgroundTasksOwnedBySync(ownerPid: number, options: { dir?: string; ownerStartMs?: number } = {}): number {
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return 0;
  const dir = options.dir ?? backgroundTaskDir();
  let signalledCount = 0;
  for (const record of readBackgroundJournals(dir)) {
    if (record.ownerPid !== ownerPid) continue;
    if (
      options.ownerStartMs !== undefined &&
      record.ownerStartMs !== undefined &&
      Math.abs(record.ownerStartMs - options.ownerStartMs) > PROCESS_START_TOLERANCE_MS
    ) continue;
    let pid = 0;
    try {
      pid = Number(readFileSync(record.pidPath, "utf8").trim());
    } catch {}
    if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlive(pid)) continue;
    if (record.childStartMs !== undefined) {
      // Linux can verify synchronously; other platforms fall back to liveness where synchronous
      // identity lookup is unavailable.
      if (processStartMatchesSync(pid, record.childStartMs) === false) continue;
    }
    if (process.platform === "win32") {
      try {
        spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          detached: true,
        }).unref();
        signalledCount += 1;
      } catch {}
    } else if (killProcessTreeSync(pid)) {
      signalledCount += 1;
    }
  }
  return signalledCount;
}

/** Atomically adds identity fields to an existing journal; a missing/reaped journal is left alone. */
export function updateBackgroundJournalIdentity(
  journalPath: string,
  fields: { ownerStartMs?: number; childStartMs?: number },
): void {
  if (fields.ownerStartMs === undefined && fields.childStartMs === undefined) return;
  const tempPath = `${journalPath}.tmp-${randomBytes(4).toString("hex")}`;
  try {
    const current = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
    if (fields.ownerStartMs !== undefined) current.ownerStartMs = fields.ownerStartMs;
    if (fields.childStartMs !== undefined) current.childStartMs = fields.childStartMs;
    writeFileSync(tempPath, JSON.stringify(current), { mode: 0o600 });
    renameSync(tempPath, journalPath);
  } catch {
    try { unlinkSync(tempPath); } catch {}
    // Journal already removed, or not writable: identity stays absent and the reaper falls back
    // to the liveness-only check, which is the pre-existing behaviour.
  }
}

/**
 * Kills every Background Task whose journal names `ownerPid` as its owner, then removes the
 * journal/PID metadata of the ones confirmed dead. Used when a Subagent child (owner of its own
 * Background Tasks) is stopped or discovered dead: those shells were spawned detached into a new
 * process group, so killing the child's group does not reach them.
 */
export async function killBackgroundTasksOwnedBy(
  ownerPid: number,
  options: KillOwnedBackgroundOptions = {},
): Promise<KillOwnedBackgroundResult> {
  const result: KillOwnedBackgroundResult = { killed: 0, pending: 0 };
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return result;
  const dir = options.dir ?? backgroundTaskDir();
  const killTree = options.killTree ?? killProcessTree;
  const matchesStart = createProcessStartMatcher();
  for (const record of readBackgroundJournals(dir)) {
    if (record.ownerPid !== ownerPid) continue;
    if (
      options.ownerStartMs !== undefined &&
      record.ownerStartMs !== undefined &&
      Math.abs(record.ownerStartMs - options.ownerStartMs) > PROCESS_START_TOLERANCE_MS
    ) {
      // Same pid number, different process instance: this task belongs to another owner.
      continue;
    }
    let pid = 0;
    try {
      pid = Number(readFileSync(record.pidPath, "utf8").trim());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        result.pending += 1;
        continue;
      }
    }
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      // A journal written moments before its shell wrote the pid file is still starting up. Leave
      // it for the next reaper pass rather than deleting the only pointer to a possible process.
      if (record.startedAt > 0 && Date.now() - record.startedAt < ORPHAN_STARTUP_GRACE_MS) {
        result.pending += 1;
        continue;
      }
      removeBackgroundTaskMeta(record);
      continue;
    }
    if (!isProcessAlive(pid)) {
      removeBackgroundTaskMeta(record);
      continue;
    }
    if (record.childStartMs !== undefined) {
      const sameProcess = await matchesStart(pid, record.childStartMs);
      if (sameProcess === false) {
        // The pid number was reused by an unrelated process; the original shell is already gone.
        removeBackgroundTaskMeta(record);
        continue;
      }
      // undefined = platform cannot report start time: fall back to liveness (kill it), not a
      // permanent skip that would leak the orphan.
    }
    if (await killTree(pid)) {
      removeBackgroundTaskMeta(record);
      result.killed += 1;
    } else {
      result.pending += 1;
    }
  }
  return result;
}
