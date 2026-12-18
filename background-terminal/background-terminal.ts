import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { access, rm } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { stripVTControlCharacters } from "node:util";
import {
  getAgentDir,
  getShellConfig,
  SettingsManager,
  SHELL_COMMAND_ENV_VAR,
  truncateLine,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ToolResultEvent,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  registerBackgroundWork as registerBackgroundWorkProvider,
  registerCompletionSource,
  runningBackgroundWork,
  type BackgroundWorkItem,
  type Completion,
} from "../shared/completion-delivery.js";
import { isProcessAlive, killProcessTree, approximateProcessStartMs, createProcessStartMatcher } from "../shared/process-tree.js";
import { updateBackgroundJournalIdentity } from "../shared/background-journals.js";

export { registerBackgroundWorkProvider, runningBackgroundWork, type BackgroundWorkItem };

// ---------------------------------------------------------------------------
// background shell execution
// ---------------------------------------------------------------------------

export interface BackgroundExecOptions {
  onData: (data: Buffer) => void | Promise<void>;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

export interface BackgroundOperations {
  exec: (command: string, cwd: string, options: BackgroundExecOptions) => Promise<{ exitCode: number | null }>;
}

const MAX_TIMEOUT_SECONDS = 2_147_483;
const POST_EXIT_PIPE_GRACE_MS = 100;
const EXECUTIONS_KEY = Symbol.for("@bytetrue/pi-background-terminal.executions.v1");
const EXIT_HOOK_KEY = Symbol.for("@bytetrue/pi-background-terminal.exit-hook.v1");
const globalExecutionState = globalThis as unknown as Record<symbol, unknown>;
const activeExecutions = (globalExecutionState[EXECUTIONS_KEY] as Map<number, () => void> | undefined) ??
  ((globalExecutionState[EXECUTIONS_KEY] = new Map<number, () => void>()) as Map<number, () => void>);

if (!globalExecutionState[EXIT_HOOK_KEY]) {
  globalExecutionState[EXIT_HOOK_KEY] = true;
  process.on("exit", () => {
    for (const killTree of activeExecutions.values()) killTree();
  });
}

function readAvailable(pipe: Readable | null): Buffer | null {
  if (!pipe) return null;
  const chunks: Buffer[] = [];
  for (let chunk = pipe.read() as Buffer | string | null; chunk !== null; chunk = pipe.read() as Buffer | string | null) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length === 0 ? null : chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

export function createBackgroundBashOperations(
  killProcessTree: (pid: number) => Promise<boolean>,
  shellPath?: string,
  onSpawn?: (pid: number) => void,
): BackgroundOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error("aborted");
      if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_SECONDS)) {
        throw new Error(`Invalid timeout: ${timeout}. Expected a positive number up to ${MAX_TIMEOUT_SECONDS}.`);
      }
      await access(cwd).catch(() => {
        throw new Error(`Working directory does not exist: ${cwd}`);
      });
      if (signal?.aborted) throw new Error("aborted");

      const { shell, args, commandTransport } = getShellConfig(shellPath);
      if (commandTransport === "stdin") {
        throw new Error("WSL-backed shells with stdin command transport are not supported");
      }

      let spawnEnv = env;
      if (!spawnEnv) {
        const binDir = join(getAgentDir(), "bin");
        const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
        const currentPath = process.env[pathKey] ?? "";
        const entries = currentPath.split(delimiter).filter(Boolean);
        spawnEnv = entries.includes(binDir)
          ? { ...process.env }
          : { ...process.env, [pathKey]: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir };
      }

      // With the "env" transport the command travels in the environment and argv already ends in Pi's runner.
      const viaEnvironment = commandTransport === "env";
      return new Promise<{ exitCode: number | null }>((resolve, reject) => {
        let child: ChildProcess;
        try {
          child = spawn(shell, viaEnvironment ? args : [...args, command], {
            cwd,
            detached: process.platform !== "win32",
            env: viaEnvironment ? { ...spawnEnv, [SHELL_COMMAND_ENV_VAR]: command } : spawnEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
        } catch (err) {
          reject(err);
          return;
        }
        const pipes = [child.stdout, child.stderr].filter((pipe): pipe is Readable => pipe !== null);
        for (const pipe of pipes) pipe.pause();

        const pid = child.pid;
        const unregisterExecution = () => {
          if (pid && activeExecutions.get(pid) === stopTree) activeExecutions.delete(pid);
        };
        const stopTree = () => {
          if (!pid || exited) return;
          const retry = () => {
            if (exited || settled || killRetryTimer) return;
            const delay = Math.min(5000, 200 * 2 ** Math.min(killAttempts, 4));
            killRetryTimer = setTimeout(() => {
              killRetryTimer = undefined;
              killAttempts += 1;
              stopTree();
            }, delay);
            killRetryTimer.unref?.();
          };
          try {
            void Promise.resolve(killProcessTree(pid)).then(
              (ok) => { if (!ok) retry(); },
              () => retry(),
            );
          } catch {
            retry();
          }
        };
        if (pid) {
          activeExecutions.set(pid, stopTree);
          try {
            onSpawn?.(pid);
          } catch {}
        }

        let exited = false;
        let settled = false;
        let writing = false;
        let code: number | null = null;
        let exitSignal: NodeJS.Signals | null = null;
        let sinkError: unknown;
        let termination: "aborted" | "timeout" | undefined;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let pipeGraceHandle: ReturnType<typeof setTimeout> | undefined;
        let killRetryTimer: ReturnType<typeof setTimeout> | undefined;
        let killAttempts = 0;

        const armPipeGrace = () => {
          if (!exited || settled || writing || pipes.every((pipe) => pipe.readableEnded || pipe.destroyed)) return;
          clearTimeout(pipeGraceHandle);
          pipeGraceHandle = setTimeout(() => {
            for (const pipe of pipes) pipe.destroy();
            maybeFinish();
          }, POST_EXIT_PIPE_GRACE_MS);
        };

        const cleanup = () => {
          clearTimeout(timeoutHandle);
          clearTimeout(pipeGraceHandle);
          clearTimeout(killRetryTimer);
          killRetryTimer = undefined;
          unregisterExecution();
          signal?.removeEventListener("abort", onAbort);
          child.removeListener("error", onChildError);
          child.removeListener("exit", onExit);
          for (const pipe of pipes) {
            pipe.removeListener("readable", onReadable);
            pipe.removeListener("end", maybeFinish);
            pipe.removeListener("error", maybeFinish);
          }
        };

        const maybeFinish = () => {
          if (settled || writing || !exited) return;
          if (!sinkError && !termination && !pipes.every((pipe) => pipe.readableEnded || pipe.destroyed)) {
            armPipeGrace();
            return;
          }
          settled = true;
          cleanup();
          if (sinkError) reject(sinkError);
          else if (termination === "aborted") reject(new Error("aborted"));
          else if (termination === "timeout") reject(new Error(`timeout:${timeout}`));
          else {
            const sigNum = exitSignal ? osConstants.signals[exitSignal as keyof typeof osConstants.signals] : undefined;
            resolve({ exitCode: code ?? (exitSignal ? 128 + (sigNum ?? 1) : null) });
          }
        };

        const terminate = (reason: "aborted" | "timeout") => {
          if (settled || termination) return;
          termination = reason;
          clearTimeout(timeoutHandle);
          signal?.removeEventListener("abort", onAbort);
          if (exited) {
            for (const pipe of pipes) pipe.destroy();
            maybeFinish();
            return;
          }
          stopTree();
        };

        const onAbort = () => terminate("aborted");
        const onChildError = (err: Error) => {
          if (settled) return;
          if (writing) {
            sinkError ??= err;
            exited = true;
            return;
          }
          settled = true;
          cleanup();
          for (const pipe of pipes) pipe.destroy();
          reject(err);
        };
        const onExit = (exitCodeValue: number | null, signalValue: NodeJS.Signals | null) => {
          exited = true;
          clearTimeout(killRetryTimer);
          killRetryTimer = undefined;
          code = exitCodeValue;
          exitSignal = signalValue;
          unregisterExecution();
          pump();
        };

        const pump = () => {
          if (writing) {
            for (const pipe of pipes) pipe.pause();
            return;
          }
          if (settled || sinkError || termination) {
            maybeFinish();
            return;
          }
          const chunk = readAvailable(child.stdout) ?? readAvailable(child.stderr);
          if (!chunk) {
            maybeFinish();
            return;
          }
          clearTimeout(pipeGraceHandle);
          let pending: void | Promise<void>;
          try {
            pending = onData(chunk);
          } catch (err) {
            sinkError = err;
            for (const pipe of pipes) pipe.destroy();
            if (!exited) stopTree();
            maybeFinish();
            return;
          }
          if (pending && typeof pending.then === "function") {
            writing = true;
            for (const pipe of pipes) pipe.pause();
            pending.then(
              () => {
                writing = false;
                pump();
              },
              (err) => {
                writing = false;
                sinkError = err;
                for (const pipe of pipes) pipe.destroy();
                if (!exited) stopTree();
                maybeFinish();
              },
            );
            return;
          }
          pump();
        };

        child.on("error", onChildError);
        child.on("exit", onExit);
        // Avoid reentrant Windows pipe reads on libuv < 1.52: https://github.com/libuv/libuv/pull/4784
        const onReadable = () => { setImmediate(pump); };
        for (const pipe of pipes) {
          pipe.on("readable", onReadable);
          pipe.on("end", maybeFinish);
          pipe.on("error", maybeFinish);
        }
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        if (timeout !== undefined) {
          timeoutHandle = setTimeout(() => terminate("timeout"), timeout * 1000);
        }
        pump();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// shell-timeout
// ---------------------------------------------------------------------------

/**
 * An explicit lifetime cap the caller actually asked for, in seconds. `0` is a
 * valid explicit value and means "no timeout" (opencode's shell contract);
 * negative, non-finite and non-number values count as absent.
 *
 * background_run keeps no default lifetime: a background task ends when the
 * command exits, when an explicit timeout expires, when background_kill stops
 * it, or when the owning Pi session shuts down. No default lifetime is applied;
 * an explicit value above the provider's own ceiling is clamped to it, because
 * the shell operation would otherwise reject the run outright. This mirrors
 * opencode's background shell, where background commands have no timeout by
 * default.
 */
function explicitTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  // Pi's shell operations reject anything above this (24.8 days). Clamp instead
  // of starting a task that immediately fails with "Invalid timeout".
  return Math.min(value, MAX_TIMEOUT_SECONDS);
}

// ---------------------------------------------------------------------------
// background manager
// ---------------------------------------------------------------------------

export type BackgroundStatus = "running" | "exited" | "killed" | "failed" | "timed_out";

export interface BackgroundTask {
  id: string;
  command: string;
  cwd: string;
  parentSessionId: string;
  status: BackgroundStatus;
  exitCode: number | null;
  createdAt: Date;
  outputPath: string;
  lineCount: number;
  tail: string;
  /** True when older output was dropped from the in-memory preview. */
  tailTruncated?: boolean;
  /** Lifetime cap in seconds, when one was explicitly set. */
  timeoutSeconds?: number;
  error?: string;
}

interface InternalTask extends BackgroundTask {
  controller: AbortController;
  notifyOnExit: boolean;
  notified: boolean;
  notificationPending: boolean;
  retired?: boolean;
  pendingCleanup?: boolean;
  settledAt?: number;
  done: Promise<void>;
  pidPath: string;
  journalPath: string;
}

interface StartOptions {
  /** Hard lifetime cap in seconds; the task is killed when it expires. */
  timeoutSeconds?: number;
  /** Shell operations to run the command with; defaults to bash with no custom shellPath. */
  operations?: BackgroundOperations;
  /** Shell path resolved from the live settings when `operations` is not supplied. */
  shellPath?: string;
  /** Environment for the child process; omit to let the backend use the default shell env. */
  env?: NodeJS.ProcessEnv;
  /** Prepended to the command (the user's shellCommandPrefix, e.g. venv activation). */
  commandPrefix?: string;
}

/** Recent-output preview held in memory for background_status; the full output lives in the file. */
const TAIL_PREVIEW_CHARS = 4000;
const SETTLED_HISTORY_LIMIT = 100;
const COMPLETION_BATCH_CAP_CHARS = 50_000;
/** Output-file cap: beyond this the file stops growing and a truncation marker is appended. */
export const OUTPUT_FILE_CAP_BYTES = 50 * 1024 * 1024;

const OUTPUT_DIR = join(tmpdir(), "background-terminal");
const TASK_ID_PATTERN = /^bg_[a-f0-9]{16}$/;

function ensureOutputDir(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o700 });
}

const TASK_SETTLE_WAIT_MS = 5_000;

async function waitForTask(done: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      done.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), TASK_SETTLE_WAIT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const ORPHAN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_STARTUP_GRACE_MS = 10_000;

async function removeOutput(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {}
}

export function sweepOrphanLogs(): void {
  ensureOutputDir();
  let entries: string[];
  try {
    entries = readdirSync(OUTPUT_DIR);
  } catch {
    return;
  }
  const live = new Set(manager.listAll(true).map((task) => task.outputPath));
  const journaled = new Set<string>();
  for (const entry of entries) {
    if (!entry.startsWith("bg_") || !entry.endsWith(".journal.json")) continue;
    const taskId = entry.slice(0, -".journal.json".length);
    // A journal that cannot be read is not a live owner and will never be reaped: treating it as
    // one would shield its log from this sweep for good.
    try {
      const record = JSON.parse(readFileSync(join(OUTPUT_DIR, entry), "utf8")) as { taskId?: string };
      if (record.taskId === taskId) journaled.add(taskId);
      else rmSync(join(OUTPUT_DIR, entry), { force: true });
    } catch {
      rmSync(join(OUTPUT_DIR, entry), { force: true });
    }
  }
  const cutoff = Date.now() - ORPHAN_MAX_AGE_MS;
  for (const entry of entries) {
    if (!entry.startsWith("bg_") || !entry.endsWith(".log")) continue;
    const path = join(OUTPUT_DIR, entry);
    const taskId = entry.slice(0, -".log".length);
    if (live.has(path) || journaled.has(taskId)) continue;
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {}
  }
}

/** What a reaped task's log holds, read once and bounded by the same cap the writer applies. */
export function describeOutput(outputPath: string): { lineCount: number; tail: string; missing: boolean } {
  let text: string;
  try {
    text = readFileSync(outputPath, "utf8");
  } catch {
    return { lineCount: 0, tail: "", missing: true };
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return { lineCount: lines.length, tail: lines.slice(-NOTIFICATION_TAIL_LINES).join("\n"), missing: false };
}

function touchLog(outputPath: string): void {
  try {
    const now = new Date();
    utimesSync(outputPath, now, now);
  } catch {
    // The log is already gone; the notice says so.
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function wrapCommand(command: string, pidPath: string): string {
  const windows = process.platform === "win32";
  return [
    windows ? "__pi_bg_pid=$(cat /proc/$$/winpid 2>/dev/null || echo $$)" : "__pi_bg_pid=$$",
    'printf \'%s\\n\' "$__pi_bg_pid" > ' + shellQuote(pidPath),
    windows ? "(\n" + command + '\n)\n__pi_bg_exit=$?\nexit "$__pi_bg_exit"' : command,
  ].join("\n");
}

function cleanupTaskMeta(task: { pidPath: string; journalPath: string }): void {
  for (const path of [task.journalPath, task.pidPath]) {
    try {
      rmSync(path, { force: true });
    } catch {}
  }
}

interface JournalRecord {
  taskId: string;
  ownerPid: number;
  command: string;
  outputPath: string;
  pidPath: string;
  journalPath: string;
  startedAt: number;
  /** Session that owns the task. Absent in journals written before this field existed. */
  parentSessionId?: string;
  cwd?: string;
  ownerStartMs?: number;
  childStartMs?: number;
}

function cleanupOrphan(record: Pick<JournalRecord, "journalPath" | "pidPath">): void {
  // The output log stays: it is the only record of what the command printed, and the notice
  // that reports the kill points at it. `sweepOrphanLogs` collects it on its 7-day rule.
  rmSync(record.journalPath, { force: true });
  rmSync(record.pidPath, { force: true });
}

let reaping: Promise<void> | undefined;

export function reapOrphans(onOrphan?: (task: BackgroundTask) => boolean): Promise<void> {
  if (reaping) return reaping;
  ensureOutputDir();
  reaping = reapOrphanPass(onOrphan).finally(() => { reaping = undefined; });
  return reaping;
}

async function reapOrphanPass(onOrphan?: (task: BackgroundTask) => boolean): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(OUTPUT_DIR);
  } catch {
    return;
  }
  const matchesStart = createProcessStartMatcher();
  for (const name of names) {
    if (!name.startsWith("bg_") || !name.endsWith(".journal.json")) continue;
    const journalPath = join(OUTPUT_DIR, name);
    try {
      const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as Partial<JournalRecord>;
      const id = name.slice(0, -".journal.json".length);
      if (!TASK_ID_PATTERN.test(id) || parsed.taskId !== id) continue;
      if (!Number.isInteger(parsed.ownerPid) || (parsed.ownerPid ?? 0) <= 0) continue;
      const ownerStartMs = typeof parsed.ownerStartMs === "number" && Number.isFinite(parsed.ownerStartMs) ? parsed.ownerStartMs : undefined;
      if (isProcessAlive(parsed.ownerPid!)) {
        if (ownerStartMs === undefined) continue;
        const sameOwner = await matchesStart(parsed.ownerPid!, ownerStartMs);
        // true = still the original owner; undefined = identity probe failed (conservative skip).
        if (sameOwner !== false) continue;
      }
      const childStartMs = typeof parsed.childStartMs === "number" && Number.isFinite(parsed.childStartMs) ? parsed.childStartMs : undefined;

      const record: JournalRecord = {
        taskId: id,
        ownerPid: parsed.ownerPid!,
        command: typeof parsed.command === "string" ? parsed.command : "",
        outputPath: join(OUTPUT_DIR, `${id}.log`),
        pidPath: join(OUTPUT_DIR, `${id}.pid`),
        journalPath,
        startedAt: typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0,
        parentSessionId: typeof parsed.parentSessionId === "string" ? parsed.parentSessionId : undefined,
        cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
        ownerStartMs,
        childStartMs,
      };

      let pid = 0;
      try {
        pid = Number(readFileSync(record.pidPath, "utf8").trim());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
      }
      const hasPid = Number.isInteger(pid) && pid > 0;
      if (!hasPid && record.startedAt > 0 && Date.now() - record.startedAt < ORPHAN_STARTUP_GRACE_MS) continue;
      let childAlive = hasPid && isProcessAlive(pid);
      if (childAlive && childStartMs !== undefined) {
        const sameChild = await matchesStart(pid, childStartMs);
        // false means the pid number was reused by an unrelated process: the original task
        // process is gone, so clean up without killing the unrelated process. undefined means the
        // platform could not report identity: fall back to liveness so the orphan is not lost.
        if (sameChild === false) childAlive = false;
      }
      if (!hasPid || !childAlive || await killProcessTree(pid)) {
        // The tool's contract says the exit arrives as a message. A task whose owner died never
        // gets to report, so the reaper reports for it to the session that started it.
        let reported = true;
        if (onOrphan && record.parentSessionId) {
          const output = describeOutput(record.outputPath);
          try {
            reported = onOrphan({
            id: record.taskId,
            command: record.command,
            cwd: record.cwd ?? "",
            parentSessionId: record.parentSessionId,
            status: "killed",
            exitCode: null,
            createdAt: new Date(record.startedAt || Date.now()),
            outputPath: record.outputPath,
            lineCount: output.lineCount,
            tail: output.tail,
            error: output.missing
              ? "the session that started it exited before the command finished; its output log is gone"
              : "the session that started it exited before the command finished",
            });
            // The notice points at this log. Keep it from being swept as an old orphan before
            // the user reads it.
            if (reported) touchLog(record.outputPath);
          } catch {
            reported = false;
          }
        }
        // A journal dropped without a durable notice cannot be reported later, so keep it.
        if (reported) cleanupOrphan(record);
      }
    } catch {}
  }
}

interface ManagerCallbacks {
  onExit?: (task: BackgroundTask) => void;
  onChange?: () => void;
}

export class BackgroundManager {

  /** `tasks` is the caller's map: /reload re-evaluates this module, so the task data is
   * pinned to a process global while the manager itself is built fresh each load. Pinning
   * the instance instead left an old prototype alive after an upgrade-reload, which is the
   * failure subagent documents at its own pin (`subagent/subagent.ts`). */
  constructor(
    private readonly tasks: Map<string, InternalTask> = new Map(),
    private readonly callbacks: ManagerCallbacks = {},
  ) {}

  /** Registers callbacks for completion notifications and task-count changes. */
  init(onExit: (task: BackgroundTask) => void, onChange?: () => void): void {
    this.callbacks.onExit = onExit;
    this.callbacks.onChange = onChange;
  }

  /**
   * Starts a command in the background and returns immediately with its task info.
   * Output streams to a file on disk until the command exits or the owning Pi session ends.
   */
  start(command: string, cwd: string, parentSessionId: string, options?: StartOptions): BackgroundTask {
    return this.toPublic(this.spawn(command, cwd, parentSessionId, options));
  }

  private spawn(command: string, cwd: string, parentSessionId: string, options?: StartOptions): InternalTask {
    ensureOutputDir();
    const id = `bg_${randomBytes(8).toString("hex")}`;
    const outputPath = join(OUTPUT_DIR, `${id}.log`);
    const pidPath = join(OUTPUT_DIR, `${id}.pid`);
    const journalPath = join(OUTPUT_DIR, `${id}.journal.json`);
    writeFileSync(outputPath, "", { flag: "wx", mode: 0o600 });
    const fileStream = createWriteStream(outputPath, { flags: "a" });
    const controller = new AbortController();
    const decoder = new StringDecoder("utf8");

    const task: InternalTask = {
      id,
      command,
      cwd,
      parentSessionId,
      status: "running",
      exitCode: null,
      createdAt: new Date(),
      outputPath,
      lineCount: 0,
      tail: "",
      tailTruncated: false,
      timeoutSeconds: options?.timeoutSeconds,
      controller,
      notifyOnExit: true,
      notified: false,
      notificationPending: false,
      done: Promise.resolve(),
      pidPath,
      journalPath,
    };

    // Without this, a write failure (ENOSPC/EACCES on a long-lived task) is an unhandled stream
    // error, which Node promotes to an uncaught exception that takes down the whole Pi process.
    fileStream.on("error", (error) => {
      task.error = `output file write failed: ${error instanceof Error ? error.message : String(error)}`;
      controller.abort();
    });
    // Output-file cap: a pathological producer (`yes`) can otherwise write tens of GB.
    // Past the cap the file stops growing and a marker line records what was dropped;
    // the task itself keeps running to its exit or explicit timeout.
    let fileBytes = 0;
    let fileCapped = false;

    const recordSpawnedPid = (_pid: number) => {
      updateBackgroundJournalIdentity(journalPath, { childStartMs: Date.now() });
    };
    const ops = options?.operations ?? createBackgroundBashOperations(killProcessTree, options?.shellPath, recordSpawnedPid);
    const outputClosed = finished(fileStream, { cleanup: true }).catch(() => {});
    // The journal lets the next extension load kill a task whose owner Pi was
    // SIGKILLed or crashed (session_shutdown cannot run on those paths).
    const execution = (async () => {
      controller.signal.throwIfAborted();
      writeFileSync(
        journalPath,
        JSON.stringify({
          taskId: id,
          ownerPid: process.pid,
          command,
          outputPath,
          pidPath,
          startedAt: Date.now(),
          ownerStartMs: approximateProcessStartMs(),
          parentSessionId,
          cwd,
        }),
        { flag: "wx", mode: 0o600 },
      );
      const wrapped = wrapCommand(options?.commandPrefix ? options.commandPrefix + "\n" + command : command, pidPath);
      return ops.exec(wrapped, cwd, {
        signal: controller.signal,
        env: options?.env,
        // The backend owns the explicit lifetime and kills the process tree on timeout.
        timeout: options?.timeoutSeconds && options.timeoutSeconds > 0 ? options.timeoutSeconds : undefined,
        onData: (chunk) => {
          this.appendTail(task, decoder.write(chunk));
          if (fileCapped) return;
          if (task.error) throw new Error(task.error);
          const remaining = OUTPUT_FILE_CAP_BYTES - fileBytes;
          const kept = chunk.subarray(0, remaining);
          let ready = kept.length === 0 || fileStream.write(kept);
          fileBytes += kept.length;
          if (chunk.length > remaining) {
            fileCapped = true;
            ready = fileStream.write("\n[output truncated at " + OUTPUT_FILE_CAP_BYTES + " bytes; further bytes dropped, producer kept running]\n") && ready;
          }
          if (!ready) return once(fileStream, "drain").then(() => {});
        },
      });
    })()
      .then(({ exitCode }) => {
        task.status = task.error ? "failed" : "exited";
        task.exitCode = exitCode;
      })
      .catch((error) => {
        if (task.error) {
          task.status = "failed";
        } else if (error instanceof Error && error.message.startsWith("timeout:")) {
          task.status = "timed_out";
        } else if (controller.signal.aborted) {
          task.status = "killed";
        } else {
          task.status = "failed";
          task.error = error instanceof Error ? error.message : String(error);
        }
      });

    task.done = execution
      .then(() => {
        this.appendTail(task, decoder.end());
        fileStream.end();
        return outputClosed;
      })
      .then(() => {
        if (task.error) task.status = "failed";
        task.settledAt = Date.now();
        cleanupTaskMeta(task);
        this.emitChange();
        this.maybeNotify(task);
        if (task.pendingCleanup) {
          cleanupTaskMeta(task);
          void removeOutput(task.outputPath);
          task.retired = true;
          this.tasks.delete(task.id);
          this.emitChange();
        }
      })
      // A throwing onExit would otherwise be an unhandled rejection, which Node promotes to an
      // uncaught exception; a failed notification must not take down the host process.
      .catch(() => {});

    this.tasks.set(id, task);
    this.emitChange();
    return task;
  }

  get(id: string, parentSessionId: string): BackgroundTask | null {
    const task = this.tasks.get(id);
    if (!task || task.retired || task.parentSessionId !== parentSessionId) return null;
    return this.toPublic(task);
  }

  list(parentSessionId: string): BackgroundTask[] {
    return this.listAll().filter((task) => task.parentSessionId === parentSessionId);
  }

  /** All tasks across sessions — used by the orphan sweep to protect live output files. */
  listAll(includeRetired = false): BackgroundTask[] {
    return Array.from(this.tasks.values())
      .filter((task) => includeRetired || !task.retired)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((task) => this.toPublic(task));
  }

  kill(id: string, parentSessionId: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.parentSessionId !== parentSessionId) return false;
    if (task.status !== "running") return false;
    // A stopped task still reports its outcome; only session cleanup is silent
    // (the session is ending, so there is no recipient).
    task.controller.abort();
    return true;
  }

  async stopAndWait(id: string, sessionId: string): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || !this.kill(id, sessionId)) throw new Error("Background command is no longer running in this session.");
    if (!(await waitForTask(task.done)) || task.status !== "killed") {
      throw new Error("Background command termination could not be confirmed.");
    }
  }

  private maybeNotify(task: InternalTask): void {
    if (task.notified) return;
    if (!task.notifyOnExit) return;
    task.notified = true;
    task.notificationPending = true;
    this.callbacks.onExit?.(this.toPublic(task));
    this.pruneSettledHistory();
  }

  pendingNotifications(parentSessionId: string): BackgroundTask[] {
    return Array.from(this.tasks.values())
      .filter((task) => task.parentSessionId === parentSessionId && task.notificationPending)
      .map((task) => this.toPublic(task));
  }

  notificationDelivered(id: string): void {
    const task = this.tasks.get(id);
    if (task) task.notificationPending = false;
    this.pruneSettledHistory();
  }

  private pruneSettledHistory(): void {
    const removable = Array.from(this.tasks.values())
      .filter((task) => !task.retired && task.status !== "running" && task.notified && !task.notificationPending)
      .sort((a, b) => (a.settledAt ?? a.createdAt.getTime()) - (b.settledAt ?? b.createdAt.getTime()));
    for (const task of removable.slice(0, -SETTLED_HISTORY_LIMIT)) {
      task.retired = true;
      task.tail = "";
    }
  }

  async clearSession(parentSessionId: string, preservePending = false): Promise<void> {
    const tasks = Array.from(this.tasks.values()).filter((task) => task.parentSessionId === parentSessionId);

    for (const task of tasks) {
      task.notifyOnExit = false;
      if (task.status === "running") task.controller.abort();
    }

    await Promise.all(
      tasks.map(async (task) => {
        const done = await waitForTask(task.done);
        if (!done) {
          // The kill could not be confirmed in the deadline. Keep the task tracked (and its
          // journal on disk) so the retry loop / exit hook / next-start reaper can still stop
          // it; forgetting it here is how a live process outlives its session with nobody left
          // to report or retry.
          if (task.status === "running") task.pendingCleanup = true;
          else {
            cleanupTaskMeta(task);
            this.tasks.delete(task.id);
          }
          return;
        }
        cleanupTaskMeta(task);
        if (!preservePending || !task.notificationPending) {
          await removeOutput(task.outputPath);
        }
        this.tasks.delete(task.id);
      }),
    );
  }

  private emitChange(): void {
    try {
      this.callbacks.onChange?.();
    } catch {
      // UI callbacks must not disrupt process lifecycle.
    }
  }

  private appendTail(task: InternalTask, chunk: string): void {
    task.lineCount += (chunk.match(/\n/g) ?? []).length;
    const combined = task.tail + chunk;
    if (combined.length > TAIL_PREVIEW_CHARS) task.tailTruncated = true;
    task.tail = combined.slice(-TAIL_PREVIEW_CHARS);
  }

  private toPublic(task: InternalTask): BackgroundTask {
    const {
      controller: _controller,
      notifyOnExit: _notifyOnExit,
      notified: _notified,
      notificationPending: _notificationPending,
      retired: _retired,
      pendingCleanup: _pendingCleanup,
      settledAt: _settledAt,
      done: _done,
      pidPath: _pidPath,
      journalPath: _journalPath,
      ...publicTask
    } = task;
    return publicTask;
  }
}

export const MANAGER_TASKS_KEY = Symbol.for("@bytetrue/pi-background-terminal.tasks");
/** The key older builds used for the manager *instance*. Read once so the first reload after an
 * upgrade keeps the tasks that build had pinned, instead of orphaning them. */
const LEGACY_MANAGER_KEY = Symbol.for("@bytetrue/pi-background-terminal.manager.v2");
const globalStore = globalThis as unknown as Record<symbol, Map<string, InternalTask> | undefined>;
const legacyTasks = (): Map<string, InternalTask> | undefined => {
  const legacy = (globalThis as unknown as Record<symbol, { tasks?: unknown } | undefined>)[LEGACY_MANAGER_KEY];
  return legacy?.tasks instanceof Map ? (legacy.tasks as Map<string, InternalTask>) : undefined;
};
// Pi can load the entry and an importing extension as separate module copies. Both
// must publish through the current runtime, including tasks started before /reload.
const callbacksKey = Symbol.for("@bytetrue/pi-background-terminal.callbacks");
const callbackStore = globalThis as unknown as Record<symbol, ManagerCallbacks | undefined>;
export const manager = new BackgroundManager(
  globalStore[MANAGER_TASKS_KEY] ??= legacyTasks() ?? new Map(),
  callbackStore[callbacksKey] ??= {},
);

registerBackgroundWorkProvider("background-terminal", (sessionId) =>
  manager
    .list(sessionId)
    .filter((task) => task.status === "running")
    .map((task) => ({ kind: "shell", id: task.id, label: task.command })),
);

// ---------------------------------------------------------------------------
// background_run
// ---------------------------------------------------------------------------

/**
 * `background_run` — a pure background executor. It never waits, never returns command
 * output inline; it starts the command and returns a task id immediately. The exit
 * (natural, failed, or an explicit lifetime expiry) wakes the agent with a completion notice.
 *
 * opencode's background shell has no timeout by default and treats an explicit timeout
 * as the only lifetime bound; this tool does the same. Pi's session shutdown is the real
 * cleanup boundary: every task the session started is killed when the session ends, so
 * "no default lifetime" cannot leave a process behind after Pi exits. A timed-out dev
 * server renews by restarting (the wake-up message says so).
 *
 * Exit notifications share one continuation per batch with subagent results.
 *
 * This being a pure background tool, print/json sessions (pi -p, subagent children)
 * need no special-casing: there is no wait to keep alive. The task runs while the
 * session lives and dies with the Pi process — in pi -p the process exits with the
 * turn (the exit notification cannot arrive), in TUI/RPC it fires normally.
 */
export function registerBackgroundRunTool(pi: ExtensionAPI): void {
  let cached: {
    key: string;
    settings: { commandPrefix?: string; shellPath?: string };
  } | null = null;

  pi.registerTool({
    name: "background_run",
    label: "Run Command in Background",
    description: `Starts a shell command in the background and returns immediately with a task id; the command keeps running on its own. Use it for work that should run hands-off — builds, test suites, dev servers, watch mode. When you need the output to decide your next step, use bash instead. After it starts, continue with other work or end your turn: its exit — natural, failed, or timed-out — arrives as a new message that starts your next turn. That notification is how you wait. There is no lifetime by default; pass timeout to set one (0 also means no timeout), and a task that hits it is killed and reported. The exit notice includes recent output. Read the log file only for missing details, not to wait for completion.`,
    promptSnippet: `Start a command in the background; its exit arrives later as a new message. Use bash when you need the result now.`,
    // Positive-first wording (decision 001): each line says what to do; the wait model is stated
    // explicitly because a bare "do not poll" left a vacuum the model filled with `sleep`.
    promptGuidelines: [
      "Use background_run for work that should run hands-off — builds, test suites, dev servers, watch mode — anything you can leave running while you do other things",
      "When you need a command's output to decide your next step, use bash — it blocks and returns the output",
      "After background_run returns, the command is already running: continue with other work or end your turn. Its exit arrives as a new message that starts your next turn — that notification is how you wait. If nothing else is ready, end your turn instead of repeatedly checking background_status or reading the log",
      "There is no lifetime by default; pass timeout (seconds) only when the command must be killed at a bound, and restart with background_run when that timeout notification arrives to renew a long-running service. Pi kills every task when the session exits",
      "For a command that may outlive bash's 120-second default, use background_run instead of blocking on bash",
    ],
    parameters: Type.Object({
      command: Type.String({ minLength: 1, description: "The shell command to run in the background" }),
      timeout: Type.Optional(
        Type.Number({
          minimum: 0,
          maximum: 2147483,
          description:
            "Lifetime cap in seconds. Omit or pass 0 for no timeout; a positive value kills the task when it expires and the completion notice says so. Negative or non-finite values are treated as absent.",
        }),
      ),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // Settings are resolved from the live ctx: an untrusted project's settings must not
      // influence shell resolution here, exactly like Pi's own built-in creation.
      const key = `${ctx.isProjectTrusted() ? "t" : "u"}:${ctx.cwd}`;
      if (cached?.key !== key) {
        cached = { key, settings: resolveShellOptions(ctx.cwd, ctx.isProjectTrusted()) };
      }
      const timeoutSeconds = explicitTimeout(params.timeout);
      const task = manager.start(params.command, ctx.cwd, ctx.sessionManager.getSessionId(), {
        timeoutSeconds,
        shellPath: cached.settings.shellPath,
        env: sessionEnv(ctx),
        commandPrefix: cached.settings.commandPrefix,
      });
      const lifetime =
        timeoutSeconds && timeoutSeconds > 0
          ? `Lifetime: ${timeoutSeconds}s; it will be killed if it runs longer.`
          : "No lifetime cap; it runs until it exits or the session ends.";
      return {
        content: [
          {
            type: "text",
            text: [
              `Started in background: ${task.id}`,
              `status: running`,
              `Output file: ${task.outputPath}`,
              lifetime,
              "Its exit will arrive as a new message with recent output. Do not poll or sleep on it: continue with other work, or end your turn instead of rereading the log.",
            ].join("\n"),
          },
        ],
        details: task,
      };
    },
  });
}

function resolveShellOptions(cwd: string, trusted: boolean): { commandPrefix?: string; shellPath?: string } {
  // The built-in shell tools run with the user's shellPath / shellCommandPrefix settings;
  // the extension API does not expose the live SettingsManager, so read the same files
  // through SettingsManager itself, honoring the project-trust decision. A broken settings
  // file must not take the extension down — fall back to defaults.
  try {
    const settings = SettingsManager.create(cwd, undefined, { projectTrusted: trusted });
    return {
      commandPrefix: settings.getShellCommandPrefix(),
      shellPath: settings.getShellPath() ?? undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Mirrors the built-in tool's session environment (PI_SESSION_ID and friends) plus the
 * agent bin dir prepended to PATH — the built-in does this via getShellEnv()
 * (dist/utils/shell.js), which is not exported from the package entry. Replicated here
 * (six lines, same semantics: prepend only when absent, case-insensitive PATH key on
 * Windows). Upgrade trigger: switch to the upstream export if one ever appears.
 */
function sessionEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile) env.PI_SESSION_FILE = sessionFile;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;

  const binDir = join(getAgentDir(), "bin");
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey] ?? "";
  if (currentPath.split(delimiter).filter(Boolean).includes(binDir)) {
    env[pathKey] = currentPath;
  } else {
    env[pathKey] = [binDir, currentPath].filter(Boolean).join(delimiter);
  }
  return env;
}

// ---------------------------------------------------------------------------
// background_status
// ---------------------------------------------------------------------------

export function registerBackgroundStatusTool(pi: ExtensionAPI): void {
  let lastPreview: Pick<BackgroundTask, "id" | "lineCount" | "tail"> | undefined;
  pi.registerTool({
    name: "background_status",
    label: "Background Task Status",
    description:
      "Check a background task by id. Returns status, exit code, output-file path, line count, and recent output. Use once for a progress check. Unchanged running previews are abbreviated. End your turn to await the exit notice.",
    promptSnippet: "Check one background task.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Task id from background_run." }),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parentSessionId = ctx.sessionManager.getSessionId();
      const task = manager.get(params.id, parentSessionId);
      if (!task) throw new Error(`No background task found with id "${params.id}".`);

      const unchanged = task.status === "running" && lastPreview?.id === task.id &&
        lastPreview.lineCount === task.lineCount && lastPreview.tail === task.tail;
      lastPreview = task.status === "running" ? { id: task.id, lineCount: task.lineCount, tail: task.tail } : undefined;
      const text = [
        formatSummary(task),
        `Output file: ${task.outputPath}`,
        `Lines so far: ${task.lineCount}`,
        formatPreview(task, unchanged),
      ].join("\n");

      return { content: [{ type: "text", text }], details: task };
    },
  });
}

function formatPreview(task: BackgroundTask, unchanged: boolean): string {
  if (unchanged) return "Preview unchanged. Continue other work or end your turn; the exit notice arrives automatically.";
  if (task.status === "running") {
    return task.tail ? `Output so far (still running):\n${stripTerminal(task.tail)}` : "(no output yet, still running)";
  }
  const preview = task.tail ? `Recent output:\n${stripTerminal(task.tail)}` : "(no output)";
  return preview + "\nUse the read tool on the output file path above to see the full output.";
}

function formatSummary(task: BackgroundTask): string {
  const parts = [`[${task.id}] ${task.command}`, `status: ${task.status}`];
  if (task.exitCode !== null) parts.push(`exitCode: ${task.exitCode}`);
  if (task.error) parts.push(`error: ${task.error}`);
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------
// background_kill
// ---------------------------------------------------------------------------

export function registerBackgroundKillTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "background_kill",
    label: "Stop Background Task",
    description:
      "Stop a running background task by id. Pi terminates the process and waits up to five seconds for it to exit, so the call can block briefly; the result reports whether the stop was confirmed, and an unconfirmed stop is an error that leaves the task tracked. A task that already finished is reported as already done rather than stopped. Use it when a build, dev server or watch process is no longer wanted, and leave a task running when you still need its output, because the exit notice carries that output. The id comes from background_run or background_status.",
    promptSnippet: "Stop one background task.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Task id from background_run." }),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parentSessionId = ctx.sessionManager.getSessionId();
      const task = manager.get(params.id, parentSessionId);
      if (!task) throw new Error(`No background task found with id "${params.id}".`);
      if (task.status !== "running") {
        return {
          content: [{ type: "text", text: `[${task.id}] is already ${task.status}; nothing to stop.` }],
          details: task,
        };
      }

      await manager.stopAndWait(params.id, parentSessionId);

      return {
        content: [{ type: "text", text: `Stopped ${task.id} (${task.command}).` }],
        details: manager.get(params.id, parentSessionId) ?? task,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// /background menu
// ---------------------------------------------------------------------------

const BACK = "Back";
const VIEW_OUTPUT = "View output";
const KILL = "Kill";

export async function runBackgroundCommand(ctx: ExtensionCommandContext, args = ""): Promise<void> {
  const sessionId = ctx.sessionManager.getSessionId();
  const trimmed = args.trim();
  if (trimmed) {
    const stopMatch = /^(?:(?:stop|kill)\s+)?(\S+)$/.exec(trimmed);
    const taskId = stopMatch ? stopMatch[1]! : trimmed;
    await manager.stopAndWait(taskId, sessionId);
    return;
  }
  if (!ctx.hasUI || ctx.mode === "rpc") return;

  while (true) {
    const tasks = manager.list(sessionId).filter((task) => task.status === "running");
    if (tasks.length === 0) {
      ctx.ui.notify("No running background commands.", "info");
      return;
    }

    const taskOptions = tasks.map(formatTaskOption);
    const selected = await ctx.ui.select("Background commands", [...taskOptions, BACK]);
    if (!selected || selected === BACK) return;

    const task = tasks[taskOptions.indexOf(selected)];
    if (!task) continue;
    await runTaskMenu(ctx, task, sessionId);
  }
}

function registerBackgroundCommand(pi: ExtensionAPI, onRefresh?: () => void): void {
  pi.registerCommand("background", {
    description: "Browse running background commands, view their output, or stop one",
    handler: async (args, ctx) => {
      await runBackgroundCommand(ctx, args);
      if (ctx.mode === "rpc") onRefresh?.();
    },
  });
}

async function runTaskMenu(ctx: ExtensionCommandContext, task: BackgroundTask, sessionId: string): Promise<void> {
  while (true) {
    const current = manager.get(task.id, sessionId) ?? task;
    const actions = [VIEW_OUTPUT];
    if (current.status === "running") actions.push(KILL);
    actions.push(BACK);

    const action = await ctx.ui.select(`${current.command} — ${current.status}`, actions);
    if (!action || action === BACK) return;

    if (action === VIEW_OUTPUT) {
      await showOutput(ctx, current);
      continue;
    }

    if (action === KILL) {
      const confirmed = await ctx.ui.confirm("Stop this background command?", current.command);
      if (!confirmed) continue;
      try {
        await manager.stopAndWait(current.id, sessionId);
        ctx.ui.notify("Background command stopped.", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
      return;
    }
  }
}

async function showOutput(ctx: ExtensionCommandContext, task: BackgroundTask): Promise<void> {
  const output = [
    `Output file: ${task.outputPath}`,
    `The log saves the first ${Math.round(OUTPUT_FILE_CAP_BYTES / 1024 / 1024)} MiB; any file truncation is marked in the log.`,
    `Recent output (last ${NOTIFICATION_TAIL_LINES} lines, up to ${TAIL_PREVIEW_CHARS} characters):`,
    formatNotificationOutput(task),
  ].join("\n\n");
  await ctx.ui.editor(`Output preview — ${truncateLine(task.command.replace(/\s+/g, " ").trim(), 100).text}`, output);
}

function formatTaskOption(task: BackgroundTask): string {
  const command = truncateLine(task.command.replace(/\s+/g, " ").trim(), 100).text;
  return `[${task.status}] ${command} — ${task.id}`;
}

// ---------------------------------------------------------------------------
// extension entry point
// ---------------------------------------------------------------------------

export default function registerBackgroundTerminal(pi: ExtensionAPI): void {
  pi.registerMessageRenderer("background-exit", (message, { expanded, outputPad, keyText }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const label = theme.bold(theme.fg("customMessageLabel", `[${message.customType}]`));
    const details = message.details as Partial<BackgroundTask> | Partial<BackgroundTask>[] | undefined;
    const detail = Array.isArray(details) ? undefined : details;
    const state = detail && notificationState(detail);
    const fallback = content.split("\n").find((line) => line.trim() && !line.trimStart().startsWith("<")) ?? "(no output)";
    const summary = truncateLine(
      detail?.id
        ? `${detail.id}${state ? ` ${state}` : ""}${detail.command ? ` — ${detail.command}` : ""}`
        : fallback,
      120,
    ).text;
    const text = expanded
      ? `${label}\n${content}`
      : `${label} ${summary} ${theme.fg("dim", `(${keyText("app.tools.expand")} to expand)`)}`;
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  });
  let currentSessionId: string | null = null;
  let updateStatus: (() => void) | undefined;
  let agentBusy = false;
  const pendingKey = Symbol.for("@bytetrue/pi-background-terminal.pending-exits.v2");
  const pendingStore = globalThis as unknown as Record<symbol, BackgroundTask[] | undefined>;
  const pendingExits = (pendingStore[pendingKey] ??= []);
  const enqueueExit = (task: BackgroundTask) => {
    const index = pendingExits.findIndex((pending) => pending.id === task.id && pending.parentSessionId === task.parentSessionId);
    if (index >= 0) pendingExits[index] = task;
    else pendingExits.push(task);
    try {
      const completion = completionEntries([task])[0]!;
      completion.message.details = summaryDetails(task);
      delivery.persist(task.parentSessionId, completion);
      return true;
    } catch (error) {
      console.warn(`Could not persist background completion ${task.id}: ${error}`);
      return false;
    }
  };

  const completionEntries = (batch: BackgroundTask[]): Completion[] => {
    if (batch.length === 0) return [];
    return formatCompletionBatches(batch).map((completion) => {
      const tasks = completion.tasks;
      return {
        ids: tasks.map((task) => task.id),
        message: {
          customType: "background-exit",
          content: completion.content,
          display: true,
          details: completion.summarized
            ? tasks.length === 1 ? summaryDetails(tasks[0]!) : tasks.map(summaryDetails)
            : tasks.length === 1 ? tasks[0] : tasks,
        },
        delivered: () => {
          for (const task of tasks) {
            manager.notificationDelivered(task.id);
            const index = pendingExits.findIndex((pending) => pending.id === task.id && pending.parentSessionId === task.parentSessionId);
            if (index >= 0) pendingExits.splice(index, 1);
          }
        },
      };
    });
  };
  const delivery = registerCompletionSource("background-terminal", {
    storageDir: join(getAgentDir(), "completion-notices"),
    sessionId: () => currentSessionId,
    send: (message, options) => pi.sendMessage(message, options),
    pending: (sessionId) => completionEntries(pendingExits.filter((task) => task.parentSessionId === sessionId)),
  });
  const flushPendingExits = (triggerTurn = true) => {
    try {
      delivery.flush(triggerTurn);
    } catch (error) {
      console.warn("Could not deliver background completions:", error);
    }
  };

  manager.init(
    (task) => {
      enqueueExit(task);
      if (!currentSessionId || task.parentSessionId !== currentSessionId) return;
      // While the agent is busy the completion waits for a turn boundary; sending it now would
      // land a steer in the middle of a run.
      if (!agentBusy) delivery.schedule();
    },
    () => updateStatus?.(),
  );

  registerBackgroundCommand(pi, () => updateStatus?.());
  registerBackgroundRunTool(pi);
  registerBackgroundStatusTool(pi);
  registerBackgroundKillTool(pi);

  let lastPage: string | undefined;
  let remindTask: string | undefined;
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "bash" && event.isError) {
      return appendBashTimeoutHint(event.content);
    }
    // Keep read results byte-for-byte intact, including nested reads in scripts. Only the
    // model's next request gets a hint when the same live log page was read twice.
    if (event.toolName !== "read" || event.isError) return;
    const { path, offset, limit } = event.input;
    if (typeof path !== "string") return;
    const id = basename(path, ".log");
    if (!id.startsWith("bg_")) return;
    const task = manager.get(id, ctx.sessionManager.getSessionId());
    if (task?.status !== "running" || resolve(ctx.cwd, path) !== task.outputPath) return;
    const page = JSON.stringify([id, offset ?? 1, limit]);
    if (lastPage === page) remindTask = id;
    lastPage = page;
  });
  pi.on("context", (event, ctx) => {
    const id = remindTask;
    remindTask = undefined;
    if (!id || manager.get(id, ctx.sessionManager.getSessionId())?.status !== "running") return;
    return { messages: [...event.messages, {
      role: "custom" as const, customType: "background-wait", display: false, timestamp: Date.now(),
      content: `Repeated log read for ${id}. Its exit will arrive automatically. Continue other work or end your turn.`,
    }] };
  });

  pi.on("agent_start", async () => {
    lastPage = undefined;
    remindTask = undefined;
    delivery.cancel();
    agentBusy = true;
  });

  // A goal loop keeps `agentBusy` true across continuations and only settles
  // when the whole loop stops. Flush at each turn boundary so a finished
  // command reaches the next continuation instead of waiting for the goal to end.
  pi.on("turn_end", async () => {
    flushPendingExits();
  });

  pi.on("agent_settled", async () => {
    agentBusy = false;
    flushPendingExits();
  });

  pi.on("session_start", async (_event, ctx) => {
    // Recover crashed owners before new work, without blocking timers or the UI. A recovered
    // orphan is reported to the session that started it; without that the parent never learns
    // its command died. Run on every session start, not just the first: a previous pass may
    // have skipped a journal whose owner was still alive (for example a Subagent child that
    // was killed later in the same startup), and a failed kill keeps its journal for a retry.
    await reapOrphans((task) => enqueueExit(task));
    sweepOrphanLogs();
    const sessionId = ctx.sessionManager.getSessionId();
    agentBusy = false;
    currentSessionId = sessionId;
    for (const task of manager.pendingNotifications(sessionId)) enqueueExit(task);
    updateStatus = () => {
      if (ctx.mode === "rpc") {
        const tasks = manager.list(sessionId).map(({ id, command, status, createdAt }) => ({
          id,
          command,
          status,
          createdAt,
        }));
        ctx.ui.setStatus("background-terminal", JSON.stringify(tasks));
        return;
      }
      const running = manager.list(sessionId).filter((task) => task.status === "running").length;
      ctx.ui.setStatus("background-terminal", running === 0 ? undefined : `bg:${running}`);
    };
    updateStatus();
    if (!agentBusy) delivery.schedule();
  });

  pi.on("session_shutdown", async (event, ctx) => {
    delivery.cancel();
    // "reload" re-fires session_shutdown/session_start on the SAME session (extensions and config
    // hot-reload), it does not end the session. Background tasks must survive a /reload.
    if (event.reason === "reload") {
      flushPendingExits();
      currentSessionId = null;
      updateStatus = undefined;
      return;
    }

    const sessionId = ctx.sessionManager.getSessionId();
    ctx.ui.setStatus("background-terminal", undefined);
    updateStatus = undefined;
    if (currentSessionId === sessionId) currentSessionId = null;
    await manager.clearSession(sessionId, true);
  });
}

function notificationState(task: Pick<Partial<BackgroundTask>, "status" | "error">): string | undefined {
  return task.status === "exited" ? task.error ? "failed" : "completed" : task.status;
}

function formatExitMessage(task: BackgroundTask): string {
  const state = notificationState(task);
  const body: string[] = [formatNotificationOutput(task)];

  if (task.status === "timed_out") {
    body.push(
      `Timed out after ${task.timeoutSeconds ?? "?"} seconds. Do not start another copy while it is still being stopped; restart with background_run to renew it if the service should keep running.`,
    );
  } else if (task.status === "failed") {
    body.push(`Error: ${task.error ?? "unknown error"}`);
  } else if (task.status === "killed") {
    body.push("The task was stopped.");
  }
  if (task.error && task.status !== "failed") body.push(`Error: ${task.error}`);
  if (task.exitCode !== null) body.push(`Exit code: ${task.exitCode}`);
  body.push(`Full output: ${task.outputPath}`);

  return `<shell id="${escapeAttribute(task.id)}" state="${state}" command="${escapeAttribute(task.command)}">\n${body.join("\n\n")}\n</shell>`;
}

interface CompletionMessage {
  content: string;
  tasks: BackgroundTask[];
  summarized: boolean;
}

function summaryDetails(task: BackgroundTask): Record<string, unknown> {
  return {
    id: task.id,
    parentSessionId: task.parentSessionId,
    status: task.status,
    exitCode: task.exitCode,
    outputPath: task.outputPath,
    ...(task.error ? { error: truncateLine(task.error, 200).text } : {}),
  };
}

function formatCompletionBatches(batch: BackgroundTask[]): CompletionMessage[] {
  let full = batch.length === 1 ? "" : `${batch.length} background tasks finished:\n\n`;
  for (let index = 0; index < batch.length; index++) {
    const separator = batch.length > 1 && index > 0 ? "\n\n" : "";
    const formatted = formatExitMessage(batch[index]!);
    if (full.length + separator.length + formatted.length > COMPLETION_BATCH_CAP_CHARS) {
      return summarizeCompletionBatches(batch);
    }
    full += separator + formatted;
  }
  return [{ content: full, tasks: batch, summarized: false }];
}

function summarizeCompletionBatches(batch: BackgroundTask[]): CompletionMessage[] {
  const header = `${batch.length} background tasks finished; output summarized to bound this notice:`;
  const messages: CompletionMessage[] = [];
  let content = header;
  let tasks: BackgroundTask[] = [];
  for (const task of batch) {
    const error = task.error ? `; Error: ${truncateLine(task.error, 200).text}` : "";
    const raw = `- ${task.id}: ${notificationState(task)}; Output: ${task.outputPath}${error}`;
    const line = raw.length > COMPLETION_BATCH_CAP_CHARS - header.length - 100
      ? truncateLine(raw, COMPLETION_BATCH_CAP_CHARS - header.length - 100).text
      : raw;
    if (tasks.length > 0 && content.length + line.length + 1 > COMPLETION_BATCH_CAP_CHARS) {
      messages.push({ content, tasks, summarized: true });
      content = header;
      tasks = [];
    }
    content += `\n${line}`;
    tasks.push(task);
  }
  if (tasks.length > 0) messages.push({ content, tasks, summarized: true });
  return messages;
}

const NOTIFICATION_TAIL_LINES = 50;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Strip terminal control sequences from model-facing output; the raw stream
 * stays in the output file for `read`. */
function stripTerminal(text: string): string {
  return stripVTControlCharacters(text).replace(CONTROL_PATTERN, "");
}

/** Bounded tail for completion notices and the output menu; the log is capped separately. */
function formatNotificationOutput(task: BackgroundTask): string {
  const raw = stripTerminal(task.tail).replace(/\s+$/, "");
  if (!raw) return "(no output)";
  const all = raw.split("\n");
  const truncatedByLines = all.length > NOTIFICATION_TAIL_LINES;
  const lines = truncatedByLines ? all.slice(-NOTIFICATION_TAIL_LINES) : all;
  const text = lines.join("\n").slice(-TAIL_PREVIEW_CHARS);
  const truncated = Boolean(task.tailTruncated) || truncatedByLines;
  return truncated ? `[earlier output omitted]\n${text}` : text;
}

const BASH_TIMEOUT_STATUS_PATTERN =
  /(?:^|\n\n)Command timed out after \d+(?:\.\d+)? seconds(?:\. The shell exited with code [^\n]+)?\s*$/;
const BASH_TIMEOUT_HINT =
  "If this is a dev server, watcher, or long-running command, use background_run instead of retrying bash with a larger timeout.";

function appendBashTimeoutHint(content: ToolResultEvent["content"]): ToolResultEventResult | undefined {
  let lastTextIndex = -1;
  for (let index = content.length - 1; index >= 0; index--) {
    if (content[index]?.type === "text") {
      lastTextIndex = index;
      break;
    }
  }
  if (lastTextIndex < 0) return undefined;
  const block = content[lastTextIndex]!;
  if (block.type !== "text" || !BASH_TIMEOUT_STATUS_PATTERN.test(block.text)) return undefined;
  const next = content.slice();
  next[lastTextIndex] = { ...block, text: `${block.text.trimEnd()}\n\n${BASH_TIMEOUT_HINT}` };
  return { content: next };
}

function escapeAttribute(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
