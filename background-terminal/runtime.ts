import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { access, rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import {
  getAgentDir,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
} from "@earendil-works/pi-coding-agent";
import {
  createBackgroundWorkRegistry,
  registerBackgroundWork as registerGlobalBackgroundWork,
  runningBackgroundWork,
  type BackgroundWorkItem,
  type BackgroundWorkRegistry,
} from "../shared/background-work.js";
import {
  createKillRetryScheduler,
  createProcessSupervisor,
  describeOutputLog,
  processSupervisor,
  registerProcessExitRegistry,
  type ProcessSupervisor,
} from "../shared/process-supervision.js";

export { runningBackgroundWork, type BackgroundWorkItem };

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

export const MAX_TIMEOUT_SECONDS = 2_147_483;
/** Recent-output preview held in memory for background_status; the full output lives in the file. */
export const TAIL_PREVIEW_CHARS = 4000;
export const NOTIFICATION_TAIL_LINES = 50;
/** Output-file cap: beyond this the file stops growing and a truncation marker is appended. */
export const OUTPUT_FILE_CAP_BYTES = 50 * 1024 * 1024;

const POST_EXIT_PIPE_GRACE_MS = 100;
const SETTLED_HISTORY_LIMIT = 100;
const TASK_SETTLE_WAIT_MS = 5_000;

const EXECUTIONS_KEY = Symbol.for("@bytetrue/pi-background-terminal.executions.v1");
const EXIT_HOOK_KEY = Symbol.for("@bytetrue/pi-background-terminal.exit-hook.v1");
export const MANAGER_TASKS_KEY = Symbol.for("@bytetrue/pi-background-terminal.tasks");
/** The key older builds used for the manager *instance*. Read once so the first reload after an
 * upgrade keeps the tasks that build had pinned, instead of orphaning them. */
const LEGACY_MANAGER_KEY = Symbol.for("@bytetrue/pi-background-terminal.manager.v2");
// Pi can load the entry and an importing extension as separate module copies. Both
// must publish through the current runtime, including tasks started before /reload.
const CALLBACKS_KEY = Symbol.for("@bytetrue/pi-background-terminal.callbacks");

const activeExecutions = registerProcessExitRegistry<() => void>(
  EXECUTIONS_KEY,
  EXIT_HOOK_KEY,
  (killTree) => killTree(),
);

/**
 * Returns a copy of `baseEnv` with `binDir` prepended to PATH if absent, preserving
 * the existing key casing on Windows (`Path` vs `PATH`).
 */
export function prependAgentBinToPath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  binDir: string = join(getAgentDir(), "bin"),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey] ?? "";
  if (!currentPath.split(delimiter).filter(Boolean).includes(binDir)) {
    env[pathKey] = currentPath ? `${binDir}${delimiter}${currentPath}` : binDir;
  }
  return env;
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

      const spawnEnv = env ?? prependAgentBinToPath(process.env);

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
        const killRetry = createKillRetryScheduler(() => {
          stopTree();
        });
        const stopTree = () => {
          if (!pid || exited) return;
          const retry = () => {
            if (exited || settled) return;
            killRetry.schedule();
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
          killRetry.cancel();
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
          killRetry.cancel();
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
 * it, or when the owning Pi session shuts down. An explicit value above the
 * provider's own ceiling is clamped to it, because the shell operation would
 * otherwise reject the run outright.
 */
function explicitTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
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

export interface InternalBackgroundTask extends BackgroundTask {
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

export interface StartBackgroundOptions {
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

export interface BackgroundManagerCallbacks {
  onExit?: (task: BackgroundTask) => void;
  onChange?: () => void;
}

export interface BackgroundManagerOptions {
  tasks?: Map<string, InternalBackgroundTask>;
  callbacks?: BackgroundManagerCallbacks;
  storageDir?: string;
  supervisor?: ProcessSupervisor;
  operations?: BackgroundOperations;
}

function ensureOutputDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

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

async function removeOutput(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {}
}

/** What a reaped task's log holds, read once and bounded by the same cap the writer applies. */
export function describeOutput(outputPath: string): { lineCount: number; tail: string; missing: boolean } {
  return describeOutputLog(outputPath, NOTIFICATION_TAIL_LINES);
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

function resolveSupervisor(storageDir?: string, supervisor?: ProcessSupervisor): ProcessSupervisor {
  if (supervisor) return supervisor;
  if (storageDir !== undefined) return createProcessSupervisor({ backgroundDir: storageDir });
  return processSupervisor;
}

export class BackgroundManager {
  private readonly tasks: Map<string, InternalBackgroundTask>;
  private readonly callbacks: BackgroundManagerCallbacks;
  private readonly supervisor: ProcessSupervisor;
  private readonly defaultOperations?: BackgroundOperations;

  /** `tasks` is the caller's map: /reload re-evaluates the module, so production pins the task
   * data to a process global while the manager itself is built fresh each load. Tests omit it
   * for an isolated map. */
  constructor(options: BackgroundManagerOptions = {}) {
    this.tasks = options.tasks ?? new Map();
    this.callbacks = options.callbacks ?? {};
    this.supervisor = resolveSupervisor(options.storageDir, options.supervisor);
    this.defaultOperations = options.operations;
  }

  storageDir(): string {
    return this.supervisor.backgroundDir();
  }

  /** Registers callbacks for completion notifications and task-count changes. */
  init(onExit: (task: BackgroundTask) => void, onChange?: () => void): void {
    this.callbacks.onExit = onExit;
    this.callbacks.onChange = onChange;
  }

  /**
   * Starts a command in the background and returns immediately with its task info.
   * Output streams to a file on disk until the command exits or the owning Pi session ends.
   */
  start(command: string, cwd: string, parentSessionId: string, options?: StartBackgroundOptions): BackgroundTask {
    return this.toPublic(this.spawn(command, cwd, parentSessionId, options));
  }

  private spawn(command: string, cwd: string, parentSessionId: string, options?: StartBackgroundOptions): InternalBackgroundTask {
    const outputDir = ensureOutputDir(this.supervisor.backgroundDir());
    const id = `bg_${randomBytes(8).toString("hex")}`;
    const outputPath = join(outputDir, `${id}.log`);
    const pidPath = join(outputDir, `${id}.pid`);
    const journalPath = join(outputDir, `${id}.journal.json`);
    writeFileSync(outputPath, "", { flag: "wx", mode: 0o600 });
    const fileStream = createWriteStream(outputPath, { flags: "a" });
    const controller = new AbortController();
    const decoder = new StringDecoder("utf8");
    const timeoutSeconds = explicitTimeout(options?.timeoutSeconds);

    const task: InternalBackgroundTask = {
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
      timeoutSeconds,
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
      this.supervisor.updateBackgroundJournalIdentity(journalPath, { childStartMs: Date.now() });
    };
    const ops =
      options?.operations ??
      this.defaultOperations ??
      createBackgroundBashOperations((pid) => this.supervisor.killTree(pid), options?.shellPath, recordSpawnedPid);
    const outputClosed = finished(fileStream, { cleanup: true }).catch(() => {});
    // The journal lets the next extension load kill a task whose owner Pi was
    // SIGKILLed or crashed (session_shutdown cannot run on those paths).
    const execution = (async () => {
      controller.signal.throwIfAborted();
      this.supervisor.writeBackgroundJournal({
        taskId: id,
        command,
        outputPath,
        pidPath,
        parentSessionId,
        cwd,
      });
      const wrapped = wrapCommand(options?.commandPrefix ? options.commandPrefix + "\n" + command : command, pidPath);
      return ops.exec(wrapped, cwd, {
        signal: controller.signal,
        env: options?.env,
        // The backend owns the explicit lifetime and kills the process tree on timeout.
        timeout: timeoutSeconds,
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
        this.supervisor.removeBackgroundTaskMeta(task);
        this.emitChange();
        this.maybeNotify(task);
        if (task.pendingCleanup) {
          this.supervisor.removeBackgroundTaskMeta(task);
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

  sweepOrphanLogs(): void {
    this.supervisor.sweepBackgroundLogs({
      liveOutputPaths: this.listAll(true).map((task) => task.outputPath),
    });
  }

  reapOrphans(onOrphan?: (task: BackgroundTask) => boolean): Promise<void> {
    return this.supervisor.reapBackground({
      onOrphan: onOrphan
        ? (orphan) =>
            onOrphan({
              id: orphan.id,
              command: orphan.command,
              cwd: orphan.cwd,
              parentSessionId: orphan.parentSessionId,
              status: "killed",
              exitCode: null,
              createdAt: new Date(orphan.startedAt || Date.now()),
              outputPath: orphan.outputPath,
              lineCount: orphan.lineCount,
              tail: orphan.tail,
              error: orphan.error,
            })
        : undefined,
    });
  }

  private maybeNotify(task: InternalBackgroundTask): void {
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
            this.supervisor.removeBackgroundTaskMeta(task);
            this.tasks.delete(task.id);
          }
          return;
        }
        this.supervisor.removeBackgroundTaskMeta(task);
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

  private appendTail(task: InternalBackgroundTask, chunk: string): void {
    task.lineCount += (chunk.match(/\n/g) ?? []).length;
    const combined = task.tail + chunk;
    if (combined.length > TAIL_PREVIEW_CHARS) task.tailTruncated = true;
    task.tail = combined.slice(-TAIL_PREVIEW_CHARS);
  }

  private toPublic(task: InternalBackgroundTask): BackgroundTask {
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

export interface BackgroundTerminalRuntimeOptions {
  /** Directory holding bg_*.log, bg_*.pid, and bg_*.journal.json. Defaults dynamically to join(tmpdir(), "background-terminal"). */
  storageDir?: string;
  /** Optional task map; tests omit this for an isolated Map, production passes the reload-pinned Map. */
  tasks?: Map<string, InternalBackgroundTask>;
  /** Optional shared callback slot; tests omit this for isolation, production passes the reload-pinned slot. */
  callbacks?: BackgroundManagerCallbacks;
  /** Optional shell-operations adapter overriding real child spawning. */
  operations?: BackgroundOperations;
  /** Optional ProcessSupervisor override; defaults to a supervisor bound to storageDir (or dynamic tmpdir()). */
  supervisor?: ProcessSupervisor;
  /** Optional BackgroundWorkRegistry; tests omit this for an isolated registry, production uses the global registry. */
  workRegistry?: BackgroundWorkRegistry;
}

export interface BackgroundTerminalRuntime {
  manager: BackgroundManager;
  storageDir(): string;
  workRegistry: BackgroundWorkRegistry;
  sweepOrphanLogs(): void;
  reapOrphans(onOrphan?: (task: BackgroundTask) => boolean): Promise<void>;
}

const globalWorkRegistry: BackgroundWorkRegistry = {
  register: (id, running) => registerGlobalBackgroundWork(id, running),
  running: (sessionId) => runningBackgroundWork(sessionId),
};

function bindWorkProvider(registry: BackgroundWorkRegistry, manager: BackgroundManager): void {
  registry.register("background-terminal", (sessionId) =>
    manager
      .list(sessionId)
      .filter((task) => task.status === "running")
      .map((task) => ({ kind: "shell", id: task.id, label: task.command })),
  );
}

/** Creates an isolated runtime with its own task map, callback slot, and work registry unless supplied. */
export function createBackgroundTerminalRuntime(
  options: BackgroundTerminalRuntimeOptions = {},
): BackgroundTerminalRuntime {
  const supervisor = resolveSupervisor(options.storageDir, options.supervisor);
  const manager = new BackgroundManager({
    tasks: options.tasks,
    callbacks: options.callbacks,
    supervisor,
    operations: options.operations,
  });
  const workRegistry = options.workRegistry ?? createBackgroundWorkRegistry();
  bindWorkProvider(workRegistry, manager);

  return {
    manager,
    storageDir: () => supervisor.backgroundDir(),
    workRegistry,
    sweepOrphanLogs: () => manager.sweepOrphanLogs(),
    reapOrphans: (onOrphan) => manager.reapOrphans(onOrphan),
  };
}

function legacyTasks(): Map<string, InternalBackgroundTask> | undefined {
  const legacy = (globalThis as unknown as Record<symbol, { tasks?: unknown } | undefined>)[LEGACY_MANAGER_KEY];
  return legacy?.tasks instanceof Map ? (legacy.tasks as Map<string, InternalBackgroundTask>) : undefined;
}

/** Creates the production runtime backed by the reload-safe global task map, callbacks slot, and work registry. */
export function createDefaultBackgroundTerminalRuntime(): BackgroundTerminalRuntime {
  const globalStore = globalThis as unknown as Record<symbol, Map<string, InternalBackgroundTask> | undefined>;
  const callbackStore = globalThis as unknown as Record<symbol, BackgroundManagerCallbacks | undefined>;
  const tasks = (globalStore[MANAGER_TASKS_KEY] ??= legacyTasks() ?? new Map());
  const callbacks = (callbackStore[CALLBACKS_KEY] ??= {});
  return createBackgroundTerminalRuntime({
    tasks,
    callbacks,
    supervisor: processSupervisor,
    workRegistry: globalWorkRegistry,
  });
}
