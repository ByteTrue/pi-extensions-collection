import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

export const BACKGROUND_TASK_DIR_NAME = "background-terminal";
export const SUBAGENT_ORPHAN_DIR_NAME = "pi-subagent";
export const BACKGROUND_TASK_ID_PATTERN = /^bg_[a-f0-9]{16}$/;
export const ORPHAN_RUN_DIR_PATTERN = /^run-([1-9][0-9]{0,9})-[A-Za-z0-9]{6}$/;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const PROCESS_START_TOLERANCE_MS = 5_000;
export const ORPHAN_STARTUP_GRACE_MS = 10_000;
export const ORPHAN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const WINDOWS_SYSTEM_DIR = join(process.env.SystemRoot || "C:\\Windows", "System32");
const KILL_VERIFY_MS = 400;
const KILL_POLL_MS = 20;
const DEFAULT_NOTIFICATION_TAIL_LINES = 50;
const DEFAULT_BACKGROUND_REAPERS_KEY = Symbol.for("pi-background-terminal.orphan-reapers");
const DEFAULT_SUBAGENT_REAPERS_KEY = Symbol.for("pi-subagent.orphan-reapers");

export interface BackgroundJournalRecord {
  taskId: string;
  ownerPid: number;
  command: string;
  outputPath: string;
  pidPath: string;
  journalPath: string;
  startedAt: number;
  parentSessionId?: string;
  parentSessionFile?: string;
  cwd?: string;
  /** Approximate process start times (Unix epoch ms) recorded at spawn, for PID-reuse checks. */
  ownerStartMs?: number;
  childStartMs?: number;
}

export interface WriteBackgroundJournalInput {
  taskId: string;
  command: string;
  outputPath: string;
  pidPath: string;
  parentSessionId?: string;
  parentSessionFile?: string;
  cwd?: string;
  ownerPid?: number;
  startedAt?: number;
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

export interface ReapedBackgroundOrphan {
  id: string;
  command: string;
  cwd: string;
  parentSessionId: string;
  startedAt: number;
  outputPath: string;
  parentSessionFile?: string;
  lineCount: number;
  tail: string;
  error: string;
}

export interface OutputLogDescription {
  lineCount: number;
  tail: string;
  missing: boolean;
}

export interface SubagentJournalRecord {
  sessionId: string;
  sessionFile?: string;
  ownerPid: number;
  childPid: number;
  journalPath: string;
  startedAt: number;
  ownerStartMs?: number;
  childStartMs?: number;
}

export type ProcessLiveness = "alive" | "dead" | "unknown";

export interface ProcessOsAdapter {
  platform: NodeJS.Platform;
  pid: number;
  now(): number;
  uptimeSeconds(): number;
  probe(pid: number): ProcessLiveness;
  probeGroup(pid: number): ProcessLiveness;
  signal(pid: number, sig: NodeJS.Signals): void;
  signalGroup(pid: number, sig: NodeJS.Signals): void;
  execFile(file: string, args: string[], timeoutMs?: number): Promise<string>;
  spawnDetached(file: string, args: string[]): void;
  readProcFile(path: string): string;
  sleep(ms: number): Promise<void>;
}

function probeTarget(targetPid: number): ProcessLiveness {
  try {
    process.kill(targetPid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

const defaultProcessOs: ProcessOsAdapter = {
  get platform() {
    return process.platform;
  },
  get pid() {
    return process.pid;
  },
  now: () => Date.now(),
  uptimeSeconds: () => process.uptime(),
  probe: (pid) => probeTarget(pid),
  probeGroup: (pid) => probeTarget(-pid),
  signal: (pid, sig) => {
    process.kill(pid, sig);
  },
  signalGroup: (pid, sig) => {
    process.kill(-pid, sig);
  },
  execFile: (file, args, timeout = 5000) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        file,
        args,
        { encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout);
        },
      );
    }),
  spawnDetached: (file, args) => {
    spawn(file, args, {
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    }).unref();
  },
  readProcFile: (path) => readFileSync(path, "utf8"),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Exposed for unit tests: parses the Linux /proc/<pid>/stat starttime (field 22, clock ticks). */
export function parseLinuxStartTime(stat: string): number | undefined {
  // The comm field is parenthesised and may itself contain spaces or ')'. Fields after the last
  // ')' start at field 3 (state); starttime is field 22, i.e. index 19 in this remainder.
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const rest = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const startTime = rest[19];
  return startTime && /^\d+$/.test(startTime) ? Number(startTime) : undefined;
}

function linuxProcessStartMs(pid: number, os: ProcessOsAdapter): number | undefined {
  try {
    const ticks = parseLinuxStartTime(os.readProcFile(`/proc/${pid}/stat`));
    const match = /^btime\s+(\d+)/m.exec(os.readProcFile("/proc/stat"));
    const boot = match ? Number(match[1]) * 1000 : undefined;
    if (ticks === undefined || boot === undefined) return undefined;
    // USER_HZ is 100 on Linux; the tolerance covers btime's 1-second granularity.
    return boot + ticks * 10;
  } catch {
    return undefined;
  }
}

async function waitForDeath(
  pid: number,
  ms: number,
  checkGroup: boolean,
  os: ProcessOsAdapter,
): Promise<boolean> {
  const deadline = os.now() + ms;
  const confirmedDead = () =>
    os.probe(pid) === "dead" && (!checkGroup || os.probeGroup(pid) === "dead");
  while (!confirmedDead()) {
    if (os.now() >= deadline) return false;
    await os.sleep(KILL_POLL_MS);
  }
  return true;
}

export interface TerminateTreeOptions {
  /** Delay between SIGTERM and SIGKILL escalation attempts (default 1500ms). */
  graceMs?: number;
  /** Returns whether the direct child process has already exited. */
  isLeaderDead?: () => boolean;
  /** Called if group/tree termination fails while the leader is still alive. Return true if fallback succeeded. */
  onFallback?: () => boolean;
  /** Receives a diagnostic message when fallback also fails or returns false. */
  onFallbackError?: (reason: string) => void;
  /** Returns false once escalation should stop (e.g. run settled or not aborted). */
  shouldEscalate?: () => boolean;
}

export interface TreeTerminationHandle {
  cancel(): void;
  forceKillNow(): void;
}

export interface ProcessSupervisorOptions {
  stateRoot?: string;
  backgroundDir?: string;
  subagentDir?: string;
  os?: ProcessOsAdapter;
}

export interface ProcessSupervisor {
  readonly platform: NodeJS.Platform;
  backgroundDir(): string;
  subagentDir(): string;
  probe(pid: number): ProcessLiveness;
  probeGroup(pid: number): ProcessLiveness;
  approximateStartMs(): number;
  processStartTimeMs(pid: number): Promise<number | undefined>;
  processStartMatches(pid: number, expectedMs: number): Promise<boolean | undefined>;
  processStartMatchesSync(pid: number, expectedMs: number): boolean | undefined;
  createStartMatcher(): (pid: number, expectedMs: number) => Promise<boolean | undefined>;
  killTree(pid: number): Promise<boolean>;
  killTreeSync(pid: number): boolean;
  killTreeOnExit(pid: number): boolean;
  terminateTree(pid: number, options?: TerminateTreeOptions): TreeTerminationHandle;
  writeBackgroundJournal(input: WriteBackgroundJournalInput): string;
  readBackgroundJournals(): BackgroundJournalRecord[];
  updateBackgroundJournalIdentity(
    journalPath: string,
    fields: { ownerStartMs?: number; childStartMs?: number },
  ): void;
  removeBackgroundTaskMeta(task: { pidPath: string; journalPath: string }): void;
  killOwnedBackgroundTasks(
    ownerPid: number,
    options?: { ownerStartMs?: number; killTree?: (pid: number) => Promise<boolean> },
  ): Promise<KillOwnedBackgroundResult>;
  killOwnedBackgroundTasksSync(ownerPid: number, options?: { ownerStartMs?: number }): number;
  sweepBackgroundLogs(options?: { liveOutputPaths?: Iterable<string>; maxAgeMs?: number }): void;
  reapBackground(options?: {
    onOrphan?: (orphan: ReapedBackgroundOrphan) => boolean;
    killTree?: (pid: number) => Promise<boolean>;
    reapersKey?: symbol;
  }): Promise<void>;
  writeSubagentJournal(
    sessionId: string,
    childPid: number,
    sessionFile?: string,
  ): SubagentJournalRecord | undefined;
  removeSubagentJournal(journal: Pick<SubagentJournalRecord, "journalPath">): void;
  reapSubagents(options?: {
    scanRunDirs?: boolean;
    onFinalizeRunDir?: (runDir: string) => void;
    killTree?: (pid: number) => Promise<boolean>;
    reapersKey?: symbol;
    maxAgeMs?: number;
  }): Promise<void>;
}

export function ensurePrivateDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

export function describeOutputLog(
  outputPath: string,
  tailLines = DEFAULT_NOTIFICATION_TAIL_LINES,
): OutputLogDescription {
  let text: string;
  try {
    text = readFileSync(outputPath, "utf8");
  } catch {
    return { lineCount: 0, tail: "", missing: true };
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return { lineCount: lines.length, tail: lines.slice(-tailLines).join("\n"), missing: false };
}

function getReaperMap(key: symbol): Map<string, Promise<void>> {
  const globals = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>;
  return (globals[key] ??= new Map<string, Promise<void>>());
}

function readPidFile(
  pidPath: string,
): { status: "ok"; pid: number } | { status: "missing" } | { status: "unreadable" } {
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    return { status: "ok", pid: Number.isSafeInteger(pid) && pid > 0 ? pid : 0 };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "unreadable" };
  }
}

function removeBackgroundTaskMeta(task: { pidPath: string; journalPath: string }): void {
  for (const path of [task.journalPath, task.pidPath]) {
    try {
      rmSync(path, { force: true });
    } catch {}
  }
}

function removeSubagentJournal(journal: Pick<SubagentJournalRecord, "journalPath">): void {
  try {
    rmSync(journal.journalPath, { force: true });
  } catch {}
}

function touchLog(outputPath: string, nowMs: number): void {
  try {
    const now = new Date(nowMs);
    utimesSync(outputPath, now, now);
  } catch {
    // The log is already gone; the notice says so.
  }
}

function readBackgroundJournalsFrom(dir: string): BackgroundJournalRecord[] {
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
      const parsed = JSON.parse(
        readFileSync(journalPath, "utf8"),
      ) as Partial<BackgroundJournalRecord>;
      if (parsed.taskId !== id) continue;
      if (
        typeof parsed.ownerPid !== "number" ||
        !Number.isSafeInteger(parsed.ownerPid) ||
        parsed.ownerPid <= 0
      )
        continue;
      records.push({
        taskId: id,
        ownerPid: parsed.ownerPid,
        command: typeof parsed.command === "string" ? parsed.command : "",
        outputPath: join(dir, `${id}.log`),
        pidPath: join(dir, `${id}.pid`),
        journalPath,
        startedAt:
          typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt)
            ? parsed.startedAt
            : 0,
        parentSessionId:
          typeof parsed.parentSessionId === "string" ? parsed.parentSessionId : undefined,
        parentSessionFile:
          typeof parsed.parentSessionFile === "string" ? parsed.parentSessionFile : undefined,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
        ownerStartMs:
          typeof parsed.ownerStartMs === "number" && Number.isFinite(parsed.ownerStartMs)
            ? parsed.ownerStartMs
            : undefined,
        childStartMs:
          typeof parsed.childStartMs === "number" && Number.isFinite(parsed.childStartMs)
            ? parsed.childStartMs
            : undefined,
      });
    } catch {
      // Unreadable journal: skip; the 7-day log sweep collects the leftover log.
    }
  }
  return records;
}

/** Atomically adds identity fields to an existing journal; a missing/reaped journal is left alone. */
function updateBackgroundJournalIdentity(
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
    try {
      unlinkSync(tempPath);
    } catch {}
    // Journal already removed or not writable: identity stays absent and the reaper falls back
    // to liveness probing.
  }
}

export function backgroundTaskDir(stateRoot?: string): string {
  return join(stateRoot ?? tmpdir(), BACKGROUND_TASK_DIR_NAME);
}

export function subagentOrphanDir(stateRoot?: string): string {
  return join(stateRoot ?? tmpdir(), SUBAGENT_ORPHAN_DIR_NAME);
}

/** Exponential backoff for retrying unconfirmed process-tree kills (200ms..3200ms, capped at 5s). */
export function killRetryDelayMs(attempt: number): number {
  return Math.min(5000, 200 * 2 ** Math.min(Math.max(0, attempt), 4));
}

export interface KillRetryScheduler {
  schedule(): void;
  cancel(): void;
}

export function createKillRetryScheduler(task: () => void): KillRetryScheduler {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  return {
    schedule() {
      if (timer) return;
      const delay = killRetryDelayMs(attempt);
      attempt += 1;
      timer = setTimeout(() => {
        timer = undefined;
        task();
      }, delay);
      timer.unref?.();
    },
    cancel() {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Pins an active-process map on `globalThis` and registers a single `process.on("exit")`
 * cascade across `/reload` and multiple module copies.
 */
export function registerProcessExitRegistry<V>(
  entriesKey: symbol,
  hookKey: symbol,
  onExit: (value: V, pid: number) => void,
): Map<number, V> {
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const entries = (globals[entriesKey] ??= new Map<number, V>()) as Map<number, V>;
  if (!globals[hookKey]) {
    globals[hookKey] = true;
    process.on("exit", () => {
      for (const [pid, killTree] of entries) onExit(killTree, pid);
    });
  }
  return entries;
}

export function createProcessSupervisor(options: ProcessSupervisorOptions = {}): ProcessSupervisor {
  const os = options.os ?? defaultProcessOs;
  const finalizedRunDirs = new Set<string>();
  const resolveBackgroundDir = () => options.backgroundDir ?? backgroundTaskDir(options.stateRoot);
  const resolveSubagentDir = () => options.subagentDir ?? subagentOrphanDir(options.stateRoot);

  const approximateStartMs = () => Math.round(os.now() - os.uptimeSeconds() * 1000);

  const processStartTimeMs = async (pid: number): Promise<number | undefined> => {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    if (os.platform === "linux") return linuxProcessStartMs(pid, os);
    if (os.platform === "darwin") {
      try {
        const out = (await os.execFile("ps", ["-o", "lstart=", "-p", String(pid)])).trim();
        const parsed = out ? Date.parse(out) : Number.NaN;
        return Number.isFinite(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    }
    if (os.platform === "win32") {
      try {
        const out = (
          await os.execFile("powershell.exe", [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `try { [DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds() } catch { exit 1 }`,
          ])
        ).trim();
        const parsed = Number(out);
        return Number.isFinite(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const processStartMatches = async (
    pid: number,
    expectedMs: number,
  ): Promise<boolean | undefined> => {
    const actual = await processStartTimeMs(pid);
    if (actual === undefined) return undefined;
    return Math.abs(actual - expectedMs) <= PROCESS_START_TOLERANCE_MS;
  };

  const processStartMatchesSync = (pid: number, expectedMs: number): boolean | undefined => {
    if (os.platform !== "linux") return undefined;
    const actual = linuxProcessStartMs(pid, os);
    if (actual === undefined) return undefined;
    return Math.abs(actual - expectedMs) <= PROCESS_START_TOLERANCE_MS;
  };

  const createStartMatcher = (): ((
    pid: number,
    expectedMs: number,
  ) => Promise<boolean | undefined>) => {
    const checks = new Map<string, Promise<boolean | undefined>>();
    return (pid, expectedMs) => {
      if (pid === os.pid) {
        return Promise.resolve(
          Math.abs(approximateStartMs() - expectedMs) <= PROCESS_START_TOLERANCE_MS,
        );
      }
      const key = `${pid}:${expectedMs}`;
      let check = checks.get(key);
      if (!check) {
        check = processStartMatches(pid, expectedMs);
        checks.set(key, check);
      }
      return check;
    };
  };

  const killTree = async (pid: number): Promise<boolean> => {
    if (!Number.isInteger(pid) || pid <= 0) return false;

    if (os.platform === "win32") {
      let attempted = false;
      try {
        await os.execFile(join(WINDOWS_SYSTEM_DIR, "taskkill.exe"), [
          "/PID",
          String(pid),
          "/T",
          "/F",
        ]);
        attempted = true;
      } catch {
        // Fall through to the single-process kill below.
      }
      if (os.probe(pid) === "dead") return true;
      try {
        os.signal(pid, "SIGKILL");
        attempted = true;
      } catch {
        // The liveness probe decides.
      }
      if (os.probe(pid) === "dead") return true;
      if (!attempted) return false;
      return waitForDeath(pid, KILL_VERIFY_MS, false, os);
    }

    if (os.platform === "darwin") {
      try {
        os.signalGroup(pid, "SIGSTOP");
      } catch {}
    }
    let groupSignalled = false;
    try {
      os.signalGroup(pid, "SIGKILL");
      groupSignalled = true;
    } catch {}
    if (groupSignalled) {
      return waitForDeath(pid, KILL_VERIFY_MS, true, os);
    }
    let directSignalled = false;
    try {
      os.signal(pid, "SIGKILL");
      directSignalled = true;
    } catch {}
    if (!directSignalled) return os.probe(pid) === "dead";
    return waitForDeath(pid, KILL_VERIFY_MS, false, os);
  };

  const killTreeSync = (pid: number): boolean => {
    if (os.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      os.signalGroup(pid, "SIGKILL");
      return true;
    } catch {
      try {
        os.signal(pid, "SIGKILL");
        return true;
      } catch {
        return false;
      }
    }
  };

  const killTreeOnExit = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (os.platform === "win32") {
      try {
        os.spawnDetached(join(WINDOWS_SYSTEM_DIR, "taskkill.exe"), [
          "/PID",
          String(pid),
          "/T",
          "/F",
        ]);
        return true;
      } catch {
        return false;
      }
    }
    return killTreeSync(pid);
  };

  const terminateTree = (
    pid: number,
    termOptions: TerminateTreeOptions = {},
  ): TreeTerminationHandle => {
    const graceMs = termOptions.graceMs ?? 1500;
    const isLeaderDead = termOptions.isLeaderDead ?? (() => false);
    const shouldEscalate = termOptions.shouldEscalate ?? (() => true);
    let timer: ReturnType<typeof setTimeout> | null = null;

    const treeAlive = () => {
      if (os.platform === "win32") return !isLeaderDead();
      return os.probeGroup(pid) !== "dead";
    };

    const runFallback = (why: string): void => {
      if (!termOptions.onFallback) {
        try {
          os.signal(pid, "SIGKILL");
        } catch (error) {
          termOptions.onFallbackError?.(
            `kill fallback failed (${why}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return;
      }
      try {
        if (termOptions.onFallback()) return;
        termOptions.onFallbackError?.(`kill fallback failed (${why}): fallback returned false`);
      } catch (error) {
        termOptions.onFallbackError?.(
          `kill fallback failed (${why}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };

    const signalTree = (sig: "SIGTERM" | "SIGKILL"): void => {
      if (os.platform === "win32" && isLeaderDead()) return;
      if (os.platform === "win32") {
        void os
          .execFile(join(WINDOWS_SYSTEM_DIR, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"])
          .catch((error: unknown) => {
            if (!isLeaderDead()) {
              runFallback(`taskkill: ${error instanceof Error ? error.message : String(error)}`);
            }
          });
        return;
      }
      try {
        os.signalGroup(pid, sig);
      } catch {
        if (!isLeaderDead()) runFallback(`process.kill(-pid, ${sig})`);
      }
    };

    const cancel = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    if (Number.isInteger(pid) && pid > 0) {
      signalTree("SIGTERM");
      const escalate = (): void => {
        timer = setTimeout(() => {
          timer = null;
          if (!shouldEscalate()) return;
          if (!treeAlive()) return;
          signalTree("SIGKILL");
          if (treeAlive()) escalate();
        }, graceMs);
        timer.unref?.();
      };
      escalate();
    }

    return {
      cancel,
      forceKillNow: () => {
        if (!Number.isInteger(pid) || pid <= 0) return;
        signalTree("SIGKILL");
      },
    };
  };

  const writeBackgroundJournal = (input: WriteBackgroundJournalInput): string => {
    const dir = resolveBackgroundDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const journalPath = join(dir, `${input.taskId}.journal.json`);
    const record: Record<string, unknown> = {
      taskId: input.taskId,
      ownerPid: input.ownerPid ?? os.pid,
      command: input.command,
      outputPath: input.outputPath,
      pidPath: input.pidPath,
      startedAt: input.startedAt ?? os.now(),
      ownerStartMs: input.ownerStartMs ?? approximateStartMs(),
    };
    if (input.parentSessionId !== undefined) record.parentSessionId = input.parentSessionId;
    if (input.parentSessionFile !== undefined) record.parentSessionFile = input.parentSessionFile;
    if (input.cwd !== undefined) record.cwd = input.cwd;
    if (input.childStartMs !== undefined) record.childStartMs = input.childStartMs;
    writeFileSync(journalPath, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    return journalPath;
  };

  const readBackgroundJournals = () => readBackgroundJournalsFrom(resolveBackgroundDir());

  const killOwnedBackgroundTasks = async (
    ownerPid: number,
    killOptions: { ownerStartMs?: number; killTree?: (pid: number) => Promise<boolean> } = {},
  ): Promise<KillOwnedBackgroundResult> => {
    const result: KillOwnedBackgroundResult = { killed: 0, pending: 0 };
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return result;
    const stopTree = killOptions.killTree ?? killTree;
    const matchesStart = createStartMatcher();
    for (const record of readBackgroundJournals()) {
      if (record.ownerPid !== ownerPid) continue;
      if (
        killOptions.ownerStartMs !== undefined &&
        record.ownerStartMs !== undefined &&
        Math.abs(record.ownerStartMs - killOptions.ownerStartMs) > PROCESS_START_TOLERANCE_MS
      ) {
        continue;
      }
      const pidRead = readPidFile(record.pidPath);
      if (pidRead.status === "unreadable") {
        result.pending += 1;
        continue;
      }
      const pid = pidRead.status === "ok" ? pidRead.pid : 0;
      if (pid <= 0) {
        if (record.startedAt > 0 && os.now() - record.startedAt < ORPHAN_STARTUP_GRACE_MS) {
          result.pending += 1;
          continue;
        }
        removeBackgroundTaskMeta(record);
        continue;
      }
      const childLiveness = os.probe(pid);
      if (childLiveness === "unknown") {
        result.pending += 1;
        continue;
      }
      if (childLiveness === "dead") {
        removeBackgroundTaskMeta(record);
        continue;
      }
      if (record.childStartMs !== undefined) {
        const sameProcess = await matchesStart(pid, record.childStartMs);
        if (sameProcess === false) {
          removeBackgroundTaskMeta(record);
          continue;
        }
      }
      if (await stopTree(pid)) {
        removeBackgroundTaskMeta(record);
        result.killed += 1;
      } else {
        result.pending += 1;
      }
    }
    return result;
  };

  const killOwnedBackgroundTasksSync = (
    ownerPid: number,
    killOptions: { ownerStartMs?: number } = {},
  ): number => {
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return 0;
    let signalledCount = 0;
    for (const record of readBackgroundJournals()) {
      if (record.ownerPid !== ownerPid) continue;
      if (
        killOptions.ownerStartMs !== undefined &&
        record.ownerStartMs !== undefined &&
        Math.abs(record.ownerStartMs - killOptions.ownerStartMs) > PROCESS_START_TOLERANCE_MS
      ) {
        continue;
      }
      const pidRead = readPidFile(record.pidPath);
      if (pidRead.status !== "ok" || pidRead.pid <= 0) continue;
      if (os.probe(pidRead.pid) !== "alive") continue;
      if (
        record.childStartMs !== undefined &&
        processStartMatchesSync(pidRead.pid, record.childStartMs) === false
      ) {
        continue;
      }
      if (killTreeOnExit(pidRead.pid)) signalledCount += 1;
    }
    return signalledCount;
  };

  const sweepBackgroundLogs = (
    sweepOptions: { liveOutputPaths?: Iterable<string>; maxAgeMs?: number } = {},
  ): void => {
    const dir = resolveBackgroundDir();
    if (!ensurePrivateDir(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    const live = new Set(sweepOptions.liveOutputPaths ?? []);
    const journaled = new Set<string>();
    for (const entry of entries) {
      if (!entry.startsWith("bg_") || !entry.endsWith(".journal.json")) continue;
      const taskId = entry.slice(0, -".journal.json".length);
      const journalPath = join(dir, entry);
      try {
        const record = JSON.parse(readFileSync(journalPath, "utf8")) as { taskId?: string };
        if (record.taskId === taskId) journaled.add(taskId);
        else rmSync(journalPath, { force: true });
      } catch {
        rmSync(journalPath, { force: true });
      }
    }
    const cutoff = os.now() - (sweepOptions.maxAgeMs ?? ORPHAN_MAX_AGE_MS);
    for (const entry of entries) {
      if (!entry.startsWith("bg_") || !entry.endsWith(".log")) continue;
      const path = join(dir, entry);
      const taskId = entry.slice(0, -".log".length);
      if (live.has(path) || journaled.has(taskId)) continue;
      try {
        if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
      } catch {}
    }
  };

  const reapBackgroundPass = async (
    dir: string,
    reapOptions: {
      onOrphan?: (orphan: ReapedBackgroundOrphan) => boolean;
      killTree?: (pid: number) => Promise<boolean>;
    },
  ): Promise<void> => {
    if (!ensurePrivateDir(dir)) return;
    const stopTree = reapOptions.killTree ?? killTree;
    const matchesStart = createStartMatcher();
    for (const record of readBackgroundJournalsFrom(dir)) {
      const ownerLiveness = os.probe(record.ownerPid);
      if (ownerLiveness === "unknown") continue;
      if (ownerLiveness === "alive") {
        if (record.ownerStartMs === undefined) continue;
        const sameOwner = await matchesStart(record.ownerPid, record.ownerStartMs);
        if (sameOwner !== false) continue;
      }
      const pidRead = readPidFile(record.pidPath);
      if (pidRead.status === "unreadable") continue;
      const pid = pidRead.status === "ok" ? pidRead.pid : 0;
      const hasPid = pid > 0;
      if (!hasPid && record.startedAt > 0 && os.now() - record.startedAt < ORPHAN_STARTUP_GRACE_MS)
        continue;
      let childLiveness: ProcessLiveness = hasPid ? os.probe(pid) : "dead";
      if (childLiveness === "unknown") continue;
      if (childLiveness === "alive" && record.childStartMs !== undefined) {
        const sameChild = await matchesStart(pid, record.childStartMs);
        if (sameChild === false) childLiveness = "dead";
      }
      if (childLiveness === "dead" || (await stopTree(pid))) {
        let reported = true;
        if (reapOptions.onOrphan && record.parentSessionId) {
          const output = describeOutputLog(record.outputPath);
          try {
            reported = reapOptions.onOrphan({
              id: record.taskId,
              command: record.command,
              cwd: record.cwd ?? "",
              parentSessionId: record.parentSessionId,
              parentSessionFile: record.parentSessionFile,
              startedAt: record.startedAt,
              outputPath: record.outputPath,
              lineCount: output.lineCount,
              tail: output.tail,
              error: output.missing
                ? "the session that started it exited before the command finished; its output log is gone"
                : "the session that started it exited before the command finished",
            });
            if (reported) touchLog(record.outputPath, os.now());
          } catch {
            reported = false;
          }
        }
        if (reported) removeBackgroundTaskMeta(record);
      }
    }
  };

  const reapBackground = (
    reapOptions: {
      onOrphan?: (orphan: ReapedBackgroundOrphan) => boolean;
      killTree?: (pid: number) => Promise<boolean>;
      reapersKey?: symbol;
    } = {},
  ): Promise<void> => {
    const dir = resolve(resolveBackgroundDir());
    const reapers = getReaperMap(reapOptions.reapersKey ?? DEFAULT_BACKGROUND_REAPERS_KEY);
    let active = reapers.get(dir);
    if (!active) {
      active = reapBackgroundPass(dir, reapOptions).finally(() => reapers.delete(dir));
      reapers.set(dir, active);
    }
    return active;
  };

  const writeSubagentJournal = (
    sessionId: string,
    childPid: number,
    sessionFile?: string,
  ): SubagentJournalRecord | undefined => {
    try {
      const dir = resolveSubagentDir();
      if (!ensurePrivateDir(dir)) return undefined;
      const id = `sub_${randomBytes(6).toString("hex")}`;
      const journalPath = join(dir, `${id}.journal.json`);
      const startedAt = os.now();
      const ownerStartMs = approximateStartMs();
      const childStartMs = startedAt;
      writeFileSync(
        journalPath,
        JSON.stringify({
          sessionId,
          sessionFile,
          ownerPid: os.pid,
          childPid,
          startedAt,
          ownerStartMs,
          childStartMs,
        }),
        { flag: "wx", mode: 0o600 },
      );
      return {
        sessionId,
        sessionFile,
        ownerPid: os.pid,
        childPid,
        journalPath,
        startedAt,
        ownerStartMs,
        childStartMs,
      };
    } catch {
      return undefined;
    }
  };

  const reapSubagentsPass = async (
    orphanDir: string,
    reapOptions: {
      scanRunDirs?: boolean;
      onFinalizeRunDir?: (runDir: string) => void;
      killTree?: (pid: number) => Promise<boolean>;
      maxAgeMs?: number;
    },
  ): Promise<void> => {
    if (!ensurePrivateDir(orphanDir)) return;
    let names: string[];
    try {
      names = readdirSync(orphanDir);
    } catch {
      return;
    }
    const scanRunDirs = reapOptions.scanRunDirs !== false;
    const maxAgeMs = reapOptions.maxAgeMs ?? ORPHAN_MAX_AGE_MS;
    const stopTree = reapOptions.killTree ?? killTree;
    const terminated = new Set<number>();
    const matchesStart = createStartMatcher();
    for (const name of names) {
      const runOwner = ORPHAN_RUN_DIR_PATTERN.exec(name);
      if (runOwner) {
        if (!scanRunDirs) continue;
        const path = join(orphanDir, name);
        const cacheKey = `${orphanDir}:${name}`;
        try {
          if (os.probe(Number(runOwner[1])) !== "dead") continue;
          const info = statSync(path);
          if (!info.isDirectory()) continue;
          if (reapOptions.onFinalizeRunDir && !finalizedRunDirs.has(cacheKey)) {
            reapOptions.onFinalizeRunDir(path);
            finalizedRunDirs.add(cacheKey);
          }
          if (os.now() - info.mtimeMs > maxAgeMs) {
            rmSync(path, { recursive: true, force: true });
            finalizedRunDirs.delete(cacheKey);
          }
        } catch {}
        continue;
      }
      if (!name.startsWith("sub_") || !name.endsWith(".journal.json")) continue;
      const journalPath = join(orphanDir, name);
      try {
        const id = name.slice(0, -".journal.json".length);
        if (!id.startsWith("sub_") || !SESSION_ID_PATTERN.test(id)) continue;
        const parsed = JSON.parse(
          readFileSync(journalPath, "utf8"),
        ) as Partial<SubagentJournalRecord>;
        if (typeof parsed.sessionId !== "string" || !SESSION_ID_PATTERN.test(parsed.sessionId))
          continue;
        if (
          parsed.sessionFile !== undefined &&
          (typeof parsed.sessionFile !== "string" ||
            !isAbsolute(parsed.sessionFile) ||
            !basename(parsed.sessionFile).endsWith(`_${parsed.sessionId}.jsonl`))
        ) {
          continue;
        }
        if (
          typeof parsed.ownerPid !== "number" ||
          !Number.isSafeInteger(parsed.ownerPid) ||
          parsed.ownerPid <= 0
        )
          continue;
        if (
          typeof parsed.childPid !== "number" ||
          !Number.isSafeInteger(parsed.childPid) ||
          parsed.childPid <= 0
        )
          continue;
        if (
          typeof parsed.startedAt !== "number" ||
          !Number.isFinite(parsed.startedAt) ||
          parsed.startedAt <= 0
        )
          continue;
        const journal: SubagentJournalRecord = {
          sessionId: parsed.sessionId,
          sessionFile: parsed.sessionFile,
          ownerPid: parsed.ownerPid,
          childPid: parsed.childPid,
          journalPath,
          startedAt: parsed.startedAt,
          ownerStartMs:
            typeof parsed.ownerStartMs === "number" && Number.isFinite(parsed.ownerStartMs)
              ? parsed.ownerStartMs
              : undefined,
          childStartMs:
            typeof parsed.childStartMs === "number" && Number.isFinite(parsed.childStartMs)
              ? parsed.childStartMs
              : undefined,
        };
        const ownerLiveness = os.probe(journal.ownerPid);
        if (ownerLiveness === "unknown") continue;
        if (ownerLiveness === "alive") {
          if (journal.ownerStartMs === undefined) continue;
          const sameOwner = await matchesStart(journal.ownerPid, journal.ownerStartMs);
          if (sameOwner !== false) continue;
        }
        if (terminated.has(journal.childPid)) continue;
        let childLiveness = os.probe(journal.childPid);
        if (childLiveness === "unknown") continue;
        if (childLiveness === "alive" && journal.childStartMs !== undefined) {
          const sameChild = await matchesStart(journal.childPid, journal.childStartMs);
          if (sameChild === false) childLiveness = "dead";
        }
        // Stop detached Background Tasks owned by the child first, even if the child already
        // exited. Keep the subagent journal while any background kill is unconfirmed.
        const background = await killOwnedBackgroundTasks(journal.childPid, {
          ownerStartMs: journal.childStartMs,
          killTree: stopTree,
        });
        if (childLiveness === "dead") {
          if (background.pending === 0) removeSubagentJournal(journal);
          continue;
        }
        if (await stopTree(journal.childPid)) {
          terminated.add(journal.childPid);
          if (background.pending === 0) removeSubagentJournal(journal);
        }
      } catch {}
    }
  };

  const reapSubagents = (
    reapOptions: {
      scanRunDirs?: boolean;
      onFinalizeRunDir?: (runDir: string) => void;
      killTree?: (pid: number) => Promise<boolean>;
      reapersKey?: symbol;
      maxAgeMs?: number;
    } = {},
  ): Promise<void> => {
    const dir = resolve(resolveSubagentDir());
    const reapers = getReaperMap(reapOptions.reapersKey ?? DEFAULT_SUBAGENT_REAPERS_KEY);
    let active = reapers.get(dir);
    if (!active) {
      active = reapSubagentsPass(dir, reapOptions).finally(() => reapers.delete(dir));
      reapers.set(dir, active);
    }
    return active;
  };

  return {
    get platform() {
      return os.platform;
    },
    backgroundDir: resolveBackgroundDir,
    subagentDir: resolveSubagentDir,
    probe: (pid) => os.probe(pid),
    probeGroup: (pid) => os.probeGroup(pid),
    approximateStartMs,
    processStartTimeMs,
    processStartMatches,
    processStartMatchesSync,
    createStartMatcher,
    killTree,
    killTreeSync,
    killTreeOnExit,
    terminateTree,
    writeBackgroundJournal,
    readBackgroundJournals,
    updateBackgroundJournalIdentity,
    removeBackgroundTaskMeta,
    killOwnedBackgroundTasks,
    killOwnedBackgroundTasksSync,
    sweepBackgroundLogs,
    reapBackground,
    writeSubagentJournal,
    removeSubagentJournal,
    reapSubagents,
  };
}

export const processSupervisor = createProcessSupervisor();
