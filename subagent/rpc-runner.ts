import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import {
  createKillRetryScheduler,
  EMPTY_KILL_RESULT,
  processSupervisor,
  registerProcessExitRegistry,
  SESSION_ID_PATTERN,
  type KillOwnedBackgroundResult,
  type ProcessSupervisor,
  type TreeTerminationHandle,
} from "../shared/process-supervision.js";
import { DEFAULT_STALL_TIMEOUT_MS, formatDuration, splitModelThinking, type PiRunConfig } from "./roles.js";

// ── Public types ──────────────────────────────────────────────────────
export type RunStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";
/** Why an Async Run ended at a budget limit (ADR 0002): a resumable failure, never a cancel. */
export type LimitReason = "max_turns" | "timeout" | "stall" | "interrupted";
/** Why a run failed at a budget limit, with the parent-facing sentence for it. */
export type RunLimit = { reason: LimitReason; text: string };
export type ToolStatus = "running" | "succeeded" | "failed";
export type SteerDisposition = "delivered" | "queued" | "handled";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  ctxTokens: number;
  turns: number;
}

export interface ToolTrace {
  id: string;
  name: string;
  args: string;
  status: ToolStatus;
  startedAt: number;
  finishedAt?: number;
}

export interface RunState {
  id: string;
  agent: string;
  prompt: string;
  sessionId: string;
  /** Child process cwd; with sessionId it locates the persisted session log. */
  cwd?: string;
  /** Effective config directory passed to the child. */
  agentDir?: string;
  status: RunStatus;
  limitReason?: LimitReason;
  startedAt?: number;
  finishedAt?: number;
  finalText: string;
  textTail: string;
  thinkingTail: string;
  stderrTail: string;
  tools: ToolTrace[];
  usage: Usage;
  model?: string;
  thinking?: string;
  errorMessage?: string;
}

export interface ProgressDetails {
  kind: "subagent-progress";
  agent: string;
  startedAt: number;
  updatedAt: number;
  final: boolean;
  run: RunState;
}

export interface SubagentRunControl {
  steer(message: string): Promise<SteerDisposition>;
}

export interface RpcSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface RpcProcessHandle {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdin: (NodeJS.WritableStream & { end: () => unknown }) | null;
  readonly stdout: (NodeJS.ReadableStream & { destroy?: () => void }) | null;
  readonly stderr: (NodeJS.ReadableStream & { destroy?: () => void }) | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export interface RpcProcessAdapter {
  spawn(spec: RpcSpawnSpec): RpcProcessHandle;
}

export interface RpcRunnerOptions {
  processAdapter?: RpcProcessAdapter;
  supervisor?: ProcessSupervisor;
  resolveCli?: () => { command: string; args: string[] };
  /** Root directory for offloaded reports (>= 40 KB); defaults dynamically to `tmpdir()`. */
  resultRoot?: string;
  activeChildren?: Map<number, number | undefined>;
}

export interface RpcRunRequest {
  cwd: string;
  prompt: string;
  config: PiRunConfig;
  runId: string;
  agent: string;
  promptSummary: string;
  sessionId: string;
  agentDir?: string;
  signal?: AbortSignal;
  onProgress?: (progress: ProgressDetails) => void;
  onControl?: (control: SubagentRunControl) => void;
}

export interface RpcRunResult {
  output: string;
  failed: boolean;
  limit?: RunLimit;
  progress: ProgressDetails;
}

export interface RpcRunner {
  run(request: RpcRunRequest): Promise<RpcRunResult>;
}

// ── Constants ─────────────────────────────────────────────────────────
type JsonObject = Record<string, unknown>;

const MAX_TAIL = 256 * 1024;
const MAX_TOOL_ARG_CHARS = 2048;
const MAX_TOOLS = 256;
const ABORT_KILL_GRACE_MS = 1500;
const POST_EXIT_PIPE_GRACE_MS = 150;
const THROTTLE_MS = 300;
const MAX_FALLBACK_OUTPUT_CHARS = 8192;
const RESULT_FILE_CHAR_THRESHOLD = 40_000;
const STEER_ACK_TIMEOUT_MS = 3_000;
const STEER_COMMAND_TIMEOUT_MS = 3_000;

const LIMIT_LABEL: Record<LimitReason, string> = {
  max_turns: "reached max turns",
  timeout: "timed out",
  stall: "stalled",
  interrupted: "was interrupted",
};

/** Child events that count as progress for the stall watchdog. */
const PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  "agent_start",
  "turn_start",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "auto_retry_start",
]);

// Active Subagent children live in a process-global map so /reload and a second module copy
// share them. On normal process exit (no session_shutdown), kill them synchronously on POSIX
// and best-effort on Windows instead of leaving orphaned child Pi processes behind.
const ACTIVE_CHILDREN_KEY = Symbol.for("pi-subagent.active-children");
const CHILD_EXIT_HOOK_KEY = Symbol.for("pi-subagent.exit-hook");
const activeSubagentChildren = registerProcessExitRegistry<number | undefined>(
  ACTIVE_CHILDREN_KEY,
  CHILD_EXIT_HOOK_KEY,
  (childStartMs, pid) => {
    try {
      processSupervisor.killOwnedBackgroundTasksSync(pid, { ownerStartMs: childStartMs });
    } catch {}
    processSupervisor.killTreeOnExit(pid);
  },
);

let toolCallCounter = 0;

// ── Internal helpers ──────────────────────────────────────────────────
export function isObj(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function oneLine(v: unknown, max = 80): string {
  return String(v || "...")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function appendTail(cur: string, next: string, max: number): string {
  if (!next) return cur;
  const c = cur + next;
  return c.length <= max ? c : c.slice(-max);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .join("");
}

function extractThinking(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isObj(b) && b.type === "thinking" && typeof b.thinking === "string" ? b.thinking : ""))
    .join("\n");
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function createRunState(request: RpcRunRequest): RunState {
  const parsed = splitModelThinking(request.config.model, request.config.thinking);
  return {
    id: request.runId,
    agent: request.agent,
    prompt: oneLine(request.promptSummary, 120) || "(empty)",
    sessionId: request.sessionId,
    cwd: request.config.cwd || request.cwd,
    agentDir: request.agentDir,
    status: "pending",
    finalText: "",
    textTail: "",
    thinkingTail: "",
    stderrTail: "",
    tools: [],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      ctxTokens: 0,
      turns: 0,
    },
    model: parsed.model,
    thinking: parsed.thinking,
  };
}

export function cloneProgress(d: ProgressDetails): ProgressDetails {
  return {
    ...d,
    run: {
      ...d.run,
      tools: d.run.tools.map((t) => ({ ...t })),
      usage: { ...d.run.usage },
    },
  };
}

function summarizeToolArgs(name: string, args: unknown): string {
  const a = isObj(args) ? args : {};
  const summary: JsonObject = {};
  if ("path" in a) summary.path = oneLine(a.path, 240);
  if ("file_path" in a) summary.file_path = oneLine(a.file_path, 240);
  if ("command" in a) summary.command = oneLine(a.command, 240);
  if ("pattern" in a) summary.pattern = oneLine(a.pattern, 120);
  if ("limit" in a) summary.limit = a.limit;
  if ("offset" in a) summary.offset = a.offset;
  if ("url" in a) summary.url = oneLine(a.url, 120);
  if ("query" in a) summary.query = oneLine(a.query, 120);
  if (name === "edit" && Array.isArray(a.edits)) summary.edits = `${a.edits.length} edit(s)`;
  if (name === "write" && "content" in a) summary.content = `<${String(a.content ?? "").length} chars>`;
  const json = JSON.stringify(Object.keys(summary).length ? summary : { tool: name });
  return json.length <= MAX_TOOL_ARG_CHARS ? json : json.slice(0, MAX_TOOL_ARG_CHARS);
}

// ── CLI, argv, and env construction ───────────────────────────────────
function findPiCliFromDir(startDir: string): string | undefined {
  let dir = startDir;
  for (;;) {
    try {
      const pkg = JSON.parse(readText(join(dir, "package.json")));
      if (isObj(pkg) && pkg.name === "@earendil-works/pi-coding-agent") {
        const bin = isObj(pkg.bin) ? str(pkg.bin.pi) ?? str(Object.values(pkg.bin)[0]) : str(pkg.bin);
        const candidates = [
          ...(bin && /\.[cm]?js$/i.test(bin) ? [resolve(dir, bin)] : []),
          join(dir, "dist", "bundle", "cli.js"),
          join(dir, "dist", "cli.js"),
        ];
        return candidates.find(isFile);
      }
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function resolvePiCli(): { command: string; args: string[] } {
  const envCli = str(process.env.PI_CLI_JS);
  if (envCli) {
    const p = resolve(envCli);
    if (!isFile(p)) throw new Error(`PI_CLI_JS missing: ${p}`);
    return { command: process.execPath, args: [p] };
  }
  const entry = str(process.argv[1]) ? resolve(process.argv[1]!) : undefined;
  const realEntry = (() => {
    try {
      return entry ? realpathSync(entry) : undefined;
    } catch {
      return undefined;
    }
  })();
  for (const candidate of [entry, realEntry]) {
    if (!candidate || !isFile(candidate)) continue;
    if (/^cli\.[cm]?js$/i.test(basename(candidate))) return { command: process.execPath, args: [candidate] };
    if (/^(?:rpc-entry|cli-runtime)\.[cm]?js$/i.test(basename(candidate)) && isFile(join(dirname(candidate), "cli.js"))) {
      return { command: process.execPath, args: [join(dirname(candidate), "cli.js")] };
    }
    const found = findPiCliFromDir(dirname(candidate));
    if (found) return { command: process.execPath, args: [found] };
  }
  if (process.env.PI_CODING_AGENT === "true" && (entry === resolve(process.execPath) || Boolean(process.versions.bun))) {
    return { command: process.execPath, args: [] };
  }
  try {
    const pkgCli = findPiCliFromDir(getPackageDir());
    if (pkgCli) return { command: process.execPath, args: [pkgCli] };
  } catch {}
  throw new Error("Cannot resolve Pi CLI entry from the current process; set PI_CLI_JS to the Pi cli.js path");
}

function buildPiArgs(cfg: PiRunConfig): string[] {
  const args = ["--mode", "rpc"];
  if (cfg.name) args.push("--name", cfg.name);
  // Defense in depth for the argv boundary: normalizeTask already gates tool input;
  // this guards any other caller.
  if (cfg.continueSession) {
    if (!SESSION_ID_PATTERN.test(cfg.continueSession)) {
      throw new Error("Invalid continuation session id: refusing to pass it to the child process.");
    }
    args.push("--session", cfg.continueSessionFile ?? cfg.continueSession);
  } else if (cfg.sessionId) {
    if (!SESSION_ID_PATTERN.test(cfg.sessionId)) {
      throw new Error("Invalid session id: refusing to pass it to the child process.");
    }
    args.push("--session-id", cfg.sessionId);
  }

  if (cfg.model) {
    // A thinking level is a real level, "off" included: appending it preserves
    // inheritance when the parent session sits at off. Pi clamps unsupported levels.
    args.push(
      "--model",
      cfg.thinking && !cfg.model.includes(":") ? `${cfg.model}:${cfg.thinking}` : cfg.model,
    );
  } else if (cfg.thinking) {
    args.push("--thinking", cfg.thinking);
  }
  if (cfg.tools) {
    if (cfg.tools.length === 0) args.push("--no-tools");
    else args.push("--tools", cfg.tools.join(","));
  }
  return args;
}

/**
 * Environment for a child Pi process: the parent's environment plus `cfg.env`.
 * `PI_SUBAGENT_CHILD` is applied last so it can never be overridden and recurse.
 */
function buildChildEnv(cfg?: PiRunConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...cfg?.env,
    PI_SUBAGENT_CHILD: "1",
  };
}

// ── Event parsing & reduction ─────────────────────────────────────────
function parseJsonEvent(line: string): JsonObject | null {
  const t = line.trim();
  if (!t) return null;
  const i = t.indexOf("{");
  if (i < 0) return null;
  try {
    const parsed = JSON.parse(t.slice(i));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function applyEvent(r: RunState, evt: JsonObject): boolean {
  const type = typeof evt.type === "string" ? evt.type : "";
  if (!type) return false;
  if (type === "agent_start" || type === "turn_start") {
    r.status = "running";
    r.startedAt ??= Date.now();
    return true;
  }
  if (type === "message_update") {
    const ae = isObj(evt.assistantMessageEvent) ? evt.assistantMessageEvent : null;
    if (!ae || typeof ae.delta !== "string") return false;
    if (ae.type === "thinking_delta") {
      r.thinkingTail = appendTail(r.thinkingTail, ae.delta, MAX_TAIL);
      return true;
    }
    if (ae.type === "text_delta") {
      r.textTail = appendTail(r.textTail, ae.delta, MAX_TAIL);
      return true;
    }
    return false;
  }
  if (type === "message_end" && isObj(evt.message)) {
    const msg = evt.message;
    if (msg.role !== "assistant") return false;
    r.usage.turns += 1;
    const u = isObj(msg.usage) ? msg.usage : null;
    const cost = isObj(u?.cost) ? u.cost : null;
    r.usage.input += num(u?.input);
    r.usage.output += num(u?.output);
    r.usage.cacheRead += num(u?.cacheRead);
    r.usage.cacheWrite += num(u?.cacheWrite);
    r.usage.cost += num(cost?.total);
    r.usage.ctxTokens = num(u?.totalTokens);
    r.thinkingTail = appendTail("", extractThinking(msg.content), MAX_TAIL);
    r.finalText = extractText(msg.content);
    r.textTail = appendTail("", r.finalText, MAX_TAIL);
    if (typeof msg.model === "string") {
      const parsed = splitModelThinking(msg.model, r.thinking);
      r.model = parsed.model;
      r.thinking = parsed.thinking;
    }
    r.errorMessage =
      str(msg.errorMessage) ??
      (msg.stopReason === "error" || msg.stopReason === "aborted" ? `Assistant ${msg.stopReason}` : undefined);
    return true;
  }
  if (type === "tool_execution_start") {
    const id = typeof evt.toolCallId === "string" ? evt.toolCallId : `t_${Date.now()}_${++toolCallCounter}`;
    const name = typeof evt.toolName === "string" ? evt.toolName : "tool";
    const args = summarizeToolArgs(name, evt.args);
    const existing = r.tools.findIndex((t) => t.id === id);
    if (existing >= 0) {
      r.tools[existing] = { ...r.tools[existing]!, args, status: "running" };
    } else {
      r.tools.push({ id, name, args, status: "running", startedAt: Date.now() });
    }
    if (r.tools.length > MAX_TOOLS) {
      r.tools.splice(0, r.tools.length - MAX_TOOLS);
    }
    return true;
  }
  if (type === "tool_execution_end") {
    const id = typeof evt.toolCallId === "string" ? evt.toolCallId : "";
    const idx = r.tools.findIndex((t) => t.id === id);
    if (idx >= 0) {
      r.tools[idx] = {
        ...r.tools[idx]!,
        status: evt.isError ? "failed" : "succeeded",
        finishedAt: Date.now(),
      };
    }
    return true;
  }
  return false;
}

function finalize(r: RunState, fallback: string): string {
  return r.finalText || fallback.trim() || r.stderrTail.trim();
}

function finalizeError(r: RunState, error: string): string {
  const reason = error.trim();
  const partial = r.finalText || r.textTail.trim();
  return partial && reason ? `${partial}\n\n${reason}` : partial || finalize(r, reason);
}

function deliverFinalResult(r: RunState, fallback: string, resultRoot?: string): string {
  const output = finalize(r, fallback);
  if (r.finalText.length < RESULT_FILE_CHAR_THRESHOLD) return output;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(resultRoot ?? tmpdir(), "pi-subagent-result-"));
    chmodSync(dir, 0o700);
    const file = join(dir, "result.md");
    writeFileSync(file, output, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    return `Complete subagent report (${output.length} characters): ${file}\nRead this file for the complete, untruncated result.`;
  } catch (error) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    throw new Error(
      "Could not write complete subagent result file: " + (error instanceof Error ? error.message : String(error)),
    );
  }
}

// ── Production child-process adapter ──────────────────────────────────
const childProcessAdapter: RpcProcessAdapter = {
  spawn(spec) {
    const isWin = process.platform === "win32";
    return spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWin,
    }) as unknown as RpcProcessHandle;
  },
};

// ── Runner factory ────────────────────────────────────────────────────
export function createRpcRunner(options: RpcRunnerOptions = {}): RpcRunner {
  const processAdapter = options.processAdapter ?? childProcessAdapter;
  const supervisor = options.supervisor ?? processSupervisor;
  const resolveCli = options.resolveCli ?? resolvePiCli;
  // Avoid registering fake test PIDs in the process-global exit hook when a test injects an adapter.
  const activeChildren =
    options.activeChildren ?? (options.processAdapter ? new Map<number, number | undefined>() : activeSubagentChildren);

  const run = (request: RpcRunRequest): Promise<RpcRunResult> => {
    const { config: cfg, prompt, signal, onProgress, onControl } = request;
    const state = createRunState(request);
    const startedAt = Date.now();
    const progress: ProgressDetails = {
      kind: "subagent-progress",
      agent: request.agent,
      startedAt,
      updatedAt: startedAt,
      final: false,
      run: state,
    };

    let lastEmit = 0;
    let closed = false;
    const emit = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < THROTTLE_MS) return;
      lastEmit = now;
      progress.updatedAt = now;
      if (!closed && onProgress) onProgress(cloneProgress(progress));
    };

    const settleProgress = (output: string, failed: boolean, limit?: RunLimit): RpcRunResult => {
      closed = true;
      progress.final = true;
      progress.updatedAt = Date.now();
      onProgress?.(cloneProgress(progress));
      return { output, failed, limit, progress: cloneProgress(progress) };
    };

    if (signal?.aborted) {
      state.status = "cancelled";
      state.errorMessage = "cancelled";
      state.finishedAt = Date.now();
      return Promise.resolve(settleProgress("cancelled", true));
    }

    let inv: { command: string; args: string[] };
    let piArgs: string[];
    let childEnv: NodeJS.ProcessEnv;
    try {
      inv = resolveCli();
      piArgs = buildPiArgs(cfg);
      childEnv = buildChildEnv(cfg);
    } catch (error) {
      return Promise.reject(error);
    }

    const targetCwd = cfg.cwd || request.cwd;
    state.cwd = targetCwd;

    return new Promise<RpcRunResult>((resolveRun) => {
      const cli = processAdapter.spawn({
        command: inv.command,
        args: [...inv.args, ...piArgs],
        cwd: targetCwd,
        env: childEnv,
      });

      const journal =
        cli.pid === undefined
          ? undefined
          : supervisor.writeSubagentJournal(state.sessionId, cli.pid, cfg.continueSessionFile);
      if (cli.pid !== undefined) activeChildren.set(cli.pid, journal?.childStartMs);
      const unregisterChild = () => {
        if (cli.pid !== undefined) activeChildren.delete(cli.pid);
      };
      const cleanupJournal = () => {
        if (!journal) return;
        try {
          supervisor.removeSubagentJournal(journal);
        } catch {}
      };
      cli.on("error", () => {
        unregisterChild();
        cleanupJournal();
      });

      const stdoutDecoder = new StringDecoder("utf-8");
      const stderrDecoder = new StringDecoder("utf-8");
      let stdoutTail = "";
      let buf = "";
      let settled = false;
      let aborted = false;
      let streamError: string | undefined;
      let agentSettledSeen = false;
      let finalStop = false;
      let assistantMessageSeen = false;
      let stdinClosed = false;
      let commandCounter = 0;
      let termination: TreeTerminationHandle | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let closeHandled = false;
      let exitCodeFromEvent: number | null | undefined;
      let backgroundCleanup: Promise<KillOwnedBackgroundResult> = Promise.resolve(EMPTY_KILL_RESULT);

      const stopChildBackgroundTasks = (): Promise<KillOwnedBackgroundResult> => {
        const pid = cli.pid;
        if (pid === undefined) return backgroundCleanup;
        backgroundCleanup = backgroundCleanup.then(async (previous) => {
          try {
            const next = await supervisor.killOwnedBackgroundTasks(pid, { ownerStartMs: journal?.childStartMs });
            return { killed: previous.killed + next.killed, pending: next.pending };
          } catch {
            return { killed: previous.killed, pending: previous.pending };
          }
        });
        return backgroundCleanup;
      };
      const backgroundRetry = createKillRetryScheduler(() => {
        void stopChildBackgroundTasks().then((result) => {
          if (result.pending === 0) cleanupJournal();
          else backgroundRetry.schedule();
        });
      });

      const pendingCommands = new Map<
        string,
        {
          resolve: (event: JsonObject) => void;
          reject: (error: Error) => void;
          timer?: ReturnType<typeof setTimeout>;
        }
      >();
      let activeSteer:
        | {
            id: string;
            wireMessage: string;
            accepted: boolean;
            delivered: boolean;
            finished: boolean;
            resolve: (disposition: SteerDisposition) => void;
            reject: (error: Error) => void;
            ackTimer?: ReturnType<typeof setTimeout>;
          }
        | undefined;
      let steerChain: Promise<void> = Promise.resolve();

      const timeoutMs = cfg.timeoutMs;
      const maxTurns = cfg.maxTurns;
      const childDead = () => cli.exitCode !== null || cli.signalCode !== null;

      const startTermination = (): void => {
        if (cli.pid === undefined) return;
        if (termination) return;
        termination = supervisor.terminateTree(cli.pid, {
          graceMs: ABORT_KILL_GRACE_MS,
          isLeaderDead: childDead,
          shouldEscalate: () => aborted && !settled,
          onFallback: () => cli.kill("SIGKILL"),
          onFallbackError: (reason) => {
            state.stderrTail = appendTail(state.stderrTail, `\n[subagent] ${reason}\n`, MAX_TAIL);
            emit();
          },
        });
      };

      const finishSteer = (disposition: SteerDisposition) => {
        const pending = activeSteer;
        if (!pending || pending.finished) return;
        pending.finished = true;
        if (pending.ackTimer) clearTimeout(pending.ackTimer);
        activeSteer = undefined;
        pending.resolve(disposition);
      };

      const failSteer = (error: Error) => {
        const pending = activeSteer;
        if (!pending || pending.finished) return;
        pending.finished = true;
        if (pending.ackTimer) clearTimeout(pending.ackTimer);
        const cmd = pendingCommands.get(pending.id);
        if (cmd) {
          pendingCommands.delete(pending.id);
          if (cmd.timer) clearTimeout(cmd.timer);
          cmd.reject(error);
        }
        activeSteer = undefined;
        pending.reject(error);
      };

      const rejectPendingCommands = (error: Error) => {
        for (const pending of pendingCommands.values()) {
          if (pending.timer) clearTimeout(pending.timer);
          pending.reject(error);
        }
        pendingCommands.clear();
      };

      const closeStdin = () => {
        if (stdinClosed || aborted) return;
        stdinClosed = true;
        cli.stdin?.end();
      };

      // A child's dialogs have no answerer but this launcher, and an unanswered
      // `extension_ui_request` blocks the whole run (docs/agents/host-api.md,
      // "Headless child sessions"). Dismiss every request, whatever its method; Pi
      // drops a response to an id it is not waiting on (`notify`, `setStatus`).
      const dismissExtensionUiRequest = (id: string): void => {
        if (stdinClosed || aborted || childDead()) return;
        try {
          cli.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id, cancelled: true })}\n`);
        } catch {
          // A dead child's stdin is reported through the normal close path.
        }
      };

      const sendCommand = (command: JsonObject, cmdTimeoutMs?: number): Promise<JsonObject> => {
        if (settled || stdinClosed || aborted || childDead()) {
          return Promise.reject(new Error("Subagent is no longer accepting RPC commands."));
        }
        const id = String(command.id ?? "");
        return new Promise((resolveCommand, rejectCommand) => {
          const timer =
            cmdTimeoutMs === undefined
              ? undefined
              : setTimeout(() => {
                  pendingCommands.delete(id);
                  rejectCommand(new Error(`Timed out waiting for Pi to accept ${String(command.type)} command.`));
                }, cmdTimeoutMs);
          timer?.unref?.();
          pendingCommands.set(id, { resolve: resolveCommand, reject: rejectCommand, timer });
          try {
            if (!cli.stdin) throw new Error("Pi stdin is unavailable.");
            cli.stdin.write(`${JSON.stringify(command)}\n`, "utf8", (error) => {
              if (!error) return;
              const pending = pendingCommands.get(id);
              if (!pending) return;
              pendingCommands.delete(id);
              if (pending.timer) clearTimeout(pending.timer);
              pending.reject(error);
            });
          } catch (error) {
            const pending = pendingCommands.get(id);
            pendingCommands.delete(id);
            if (pending?.timer) clearTimeout(pending.timer);
            rejectCommand(error instanceof Error ? error : new Error(String(error)));
          }
        });
      };

      const steerNow = async (message: string): Promise<SteerDisposition> => {
        if (settled || agentSettledSeen || aborted || stdinClosed || childDead()) {
          throw new Error("Subagent is no longer running; send a Continuation Message with subagent_steer instead.");
        }
        const id = `steer-${++commandCounter}`;
        // Pi's user message_end has no command id. A unique wire marker prevents a
        // late delivery from acknowledging a later steer with identical text.
        const wireMessage = `[subagent-steer:${id}]\n${message}`;
        const dispositionPromise = new Promise<SteerDisposition>((resolveSteer, rejectSteer) => {
          activeSteer = {
            id,
            wireMessage,
            accepted: false,
            delivered: false,
            finished: false,
            resolve: resolveSteer,
            reject: rejectSteer,
          };
        });
        // Settlement can reject this while sendCommand is still awaited. Mark the
        // rejection as observed now; the caller still receives it after that await.
        void dispositionPromise.catch(() => undefined);
        try {
          const response = await sendCommand({ id, type: "steer", message: wireMessage }, STEER_COMMAND_TIMEOUT_MS);
          const pending = activeSteer;
          if (!pending || pending.finished || pending.wireMessage !== wireMessage) return dispositionPromise;
          if (response.success !== true) {
            failSteer(new Error(str(response.error) ?? "Pi rejected the steering message."));
            return dispositionPromise;
          }
          const disposition = isObj(response.data) ? str(response.data.disposition) : undefined;
          if (disposition === "handled") {
            finishSteer("handled");
            return dispositionPromise;
          }
          pending.accepted = true;
          if (pending.delivered) {
            finishSteer("delivered");
            return dispositionPromise;
          }
          pending.ackTimer = setTimeout(() => finishSteer("queued"), STEER_ACK_TIMEOUT_MS);
          pending.ackTimer.unref?.();
        } catch (error) {
          failSteer(error instanceof Error ? error : new Error(String(error)));
        }
        return dispositionPromise;
      };

      const steer = (message: string): Promise<SteerDisposition> => {
        const result = steerChain.then(() => steerNow(message));
        steerChain = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      };

      const onAbort = () => abort();
      const done = (v: { output: string; failed: boolean; limit?: RunLimit }) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (termination) {
          termination.cancel();
          termination = null;
        }
        if (closeGraceTimer) {
          clearTimeout(closeGraceTimer);
          closeGraceTimer = null;
        }
        disarmStall();
        signal?.removeEventListener("abort", onAbort);
        resolveRun(settleProgress(v.output, v.failed, v.limit));
      };

      const fallbackOutput = () => {
        if (assistantMessageSeen) return state.finalText;
        const raw = stdoutTail || state.stderrTail;
        return raw.length > MAX_FALLBACK_OUTPUT_CHARS
          ? `[truncated output]\n${raw.slice(-MAX_FALLBACK_OUTPUT_CHARS)}`
          : raw;
      };

      // Stall watchdog: re-armed on every progress event. While a tool is executing the child
      // is silent by design, so the window is paused between tool_execution_start and end.
      const stallTimeoutMs = cfg.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      let activeToolExecs = 0;
      const disarmStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = null;
      };
      const armStall = () => {
        disarmStall();
        if (stallTimeoutMs === 0 || aborted) return;
        stallTimer = setTimeout(() => abort("stall"), stallTimeoutMs);
        stallTimer?.unref?.();
      };
      const noteProgress = () => {
        if (activeToolExecs > 0) disarmStall();
        else armStall();
      };

      // A budget limit is a resumable failure (ADR 0002): the partial output is kept and the
      // parent continues the same child session with a Continuation Message (subagent_steer).
      const limitResult = (reason: LimitReason): { output: string; failed: boolean; limit: RunLimit } => {
        const elapsedMs = Math.max(0, (state.finishedAt ?? Date.now()) - (state.startedAt ?? 0));
        const text =
          reason === "timeout"
            ? `timed out after ${formatDuration(elapsedMs)} (limit: ${timeoutMs === undefined ? "unset" : formatDuration(timeoutMs)}, turns: ${state.usage.turns})`
            : reason === "stall"
              ? `stalled: no progress for ${formatDuration(stallTimeoutMs)} (turns: ${state.usage.turns})`
              : `reached maximum limit of ${maxTurns ?? 0} turns (turns: ${state.usage.turns})`;
        return { output: finalize(state, fallbackOutput()), failed: true, limit: { reason, text } };
      };

      const abort = (reason?: LimitReason) => {
        if (aborted) return;
        aborted = true;
        void stopChildBackgroundTasks();
        const error = new Error(reason ? `Subagent ${LIMIT_LABEL[reason]}.` : "Subagent is stopping.");
        failSteer(error);
        rejectPendingCommands(error);
        if (reason) state.limitReason = reason;
        disarmStall();
        startTermination();
      };

      if (timeoutMs !== undefined) {
        // After agent_settled the outcome is decided; a lingering process is just killed.
        timeoutTimer = setTimeout(() => (agentSettledSeen ? startTermination() : abort("timeout")), timeoutMs);
        timeoutTimer?.unref?.();
      }
      armStall();

      signal?.addEventListener("abort", onAbort, { once: true });
      state.status = "running";
      state.startedAt = startedAt;
      emit(true);

      const processLine = (line: string) => {
        if (aborted) return;
        const evt = parseJsonEvent(line);
        if (!evt) return;
        if (evt.type === "extension_ui_request") {
          const id = str(evt.id);
          if (id) dismissExtensionUiRequest(id);
          return;
        }
        if (evt.type === "response") {
          const id = str(evt.id);
          const pending = id ? pendingCommands.get(id) : undefined;
          if (pending && id) {
            const active = activeSteer?.id === id ? activeSteer : undefined;
            if (active && evt.success !== true) {
              failSteer(new Error(str(evt.error) ?? "Pi rejected the steering message."));
              return;
            }
            pendingCommands.delete(id);
            if (pending.timer) clearTimeout(pending.timer);
            pending.resolve(evt);
            if (active) {
              const disposition = isObj(evt.data) ? str(evt.data.disposition) : undefined;
              if (disposition === "handled") finishSteer("handled");
              else {
                active.accepted = true;
                if (active.delivered) finishSteer("delivered");
              }
            }
          }
          return;
        }
        if (PROGRESS_EVENTS.has(String(evt.type))) {
          if (evt.type === "tool_execution_start") activeToolExecs += 1;
          if (evt.type === "tool_execution_end") activeToolExecs = Math.max(0, activeToolExecs - 1);
          noteProgress();
          if (evt.type !== "message_start") finalStop = false;
        }
        if (evt.type === "agent_settled") {
          agentSettledSeen = true;
          // A matching user message proves delivery even when the RPC response is still in flight.
          if (activeSteer?.delivered) finishSteer("delivered");
          else
            failSteer(
              new Error(
                "Subagent settled before Pi acknowledged the steering message; send a Continuation Message with subagent_steer instead.",
              ),
            );
          // The child settled: no further progress is expected, so silence is not a stall.
          disarmStall();
          closeStdin();
        }
        if (evt.type === "message_end" && isObj(evt.message)) {
          if (
            evt.message.role === "user" &&
            activeSteer &&
            extractText(evt.message.content) === activeSteer.wireMessage
          ) {
            activeSteer.delivered = true;
            if (activeSteer.accepted) finishSteer("delivered");
          }
          if (evt.message.role === "assistant") {
            assistantMessageSeen = true;
            finalStop = evt.message.stopReason === "stop";
          }
        }
        if (applyEvent(state, evt)) {
          emit(evt.type === "agent_start");
          if (evt.type === "turn_start" && maxTurns !== undefined && state.usage.turns >= maxTurns && !aborted) {
            abort("max_turns");
          }
        }
      };

      const processStdout = (text: string) => {
        stdoutTail = appendTail(stdoutTail, text, MAX_FALLBACK_OUTPUT_CHARS + 1);
        buf += text;
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          processLine(line.endsWith("\r") ? line.slice(0, -1) : line);
          nl = buf.indexOf("\n");
        }
      };

      cli.stdout?.on("data", (d: Buffer) => {
        if (aborted) return;
        processStdout(stdoutDecoder.write(d));
      });

      cli.stderr?.on("data", (d: Buffer) => {
        state.stderrTail = appendTail(state.stderrTail, stderrDecoder.write(d), MAX_TAIL);
      });

      cli.stdin?.on("error", (e: Error & { code?: string }) => {
        if (!settled && !aborted && e.code !== "EPIPE") {
          streamError = e.message;
          abort();
        }
      });

      cli.on("error", (e) => {
        if (settled) return;
        void stopChildBackgroundTasks();
        const error = e instanceof Error ? e : new Error(String(e));
        failSteer(error);
        rejectPendingCommands(error);
        state.status = aborted ? "cancelled" : "failed";
        state.errorMessage = error.message;
        state.finishedAt = Date.now();
        done({ output: finalizeError(state, state.errorMessage), failed: true });
      });

      const finishOnClose = (code: number | null) => {
        if (closeHandled) return;
        closeHandled = true;
        unregisterChild();
        if (closeGraceTimer) {
          clearTimeout(closeGraceTimer);
          closeGraceTimer = null;
        }
        if (aborted && supervisor.platform !== "win32") termination?.forceKillNow();
        if (termination) {
          termination.cancel();
          termination = null;
        }
        stdinClosed = true;
        // Even a settled run can have left detached Background Tasks behind if the child exited
        // abruptly. Wait for their cleanup before reporting settlement so session shutdown drains
        // them instead of resolving first and exiting. If a kill is still unconfirmed, keep the
        // journal and retry on an unref timer so the task is not forgotten.
        void stopChildBackgroundTasks().then((background) => {
          if (background.pending === 0) cleanupJournal();
          else backgroundRetry.schedule();
          const closeError = new Error(
            `Subagent Pi process exited before completing the RPC command (exit ${code ?? "?"}).`,
          );
          failSteer(closeError);
          rejectPendingCommands(closeError);
          if (settled) return;
          processStdout(stdoutDecoder.end());
          if (buf.trim()) processLine(buf);
          buf = "";
          state.stderrTail = appendTail(state.stderrTail, stderrDecoder.end(), MAX_TAIL);
          state.finishedAt = Date.now();

          if (streamError) {
            state.status = "failed";
            state.errorMessage = streamError;
            done({ output: finalizeError(state, streamError), failed: true });
            return;
          }
          if (state.limitReason) {
            state.status = "failed";
            done(limitResult(state.limitReason));
            return;
          }
          if (aborted) {
            state.status = "cancelled";
            state.errorMessage = "cancelled";
            done({ output: finalize(state, "cancelled"), failed: true });
            return;
          }
          if (state.errorMessage) {
            state.status = "failed";
            done({ output: finalizeError(state, state.errorMessage), failed: true });
            return;
          }
          if (code === 0 || (agentSettledSeen && finalStop)) {
            let output: string;
            try {
              output = deliverFinalResult(state, fallbackOutput(), options.resultRoot);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              state.status = "failed";
              state.errorMessage = message;
              done({ output: message, failed: true });
              return;
            }
            if (state.status === "pending" || state.status === "running") {
              state.status = "succeeded";
            }
            done({ output, failed: false });
            return;
          }
          state.status = "failed";
          const errBrief = state.stderrTail.trim() || stdoutTail.trim() || `exit ${code ?? "?"}`;
          state.errorMessage =
            errBrief.length > MAX_FALLBACK_OUTPUT_CHARS
              ? errBrief.slice(-MAX_FALLBACK_OUTPUT_CHARS)
              : errBrief;
          done({ output: finalizeError(state, state.errorMessage), failed: true });
        });
      };

      // A grandchild that inherited the child's stdio pipes keeps `close` from firing even after
      // the direct child exited. Give the pipes a short drain window, then finalize from what we
      // have so the run settles and releases its session lease instead of hanging forever.
      cli.on("exit", (code) => {
        exitCodeFromEvent = code;
        if (closeHandled || closeGraceTimer) return;
        closeGraceTimer = setTimeout(() => {
          closeGraceTimer = null;
          for (const stream of [cli.stdout, cli.stderr]) {
            try {
              stream?.destroy?.();
            } catch {}
          }
          finishOnClose(exitCodeFromEvent ?? null);
        }, POST_EXIT_PIPE_GRACE_MS);
      });

      cli.on("close", (code) => {
        finishOnClose(code);
      });

      onControl?.({ steer });
      void sendCommand({ id: `prompt-${++commandCounter}`, type: "prompt", message: prompt })
        .then((response) => {
          if (settled || aborted) return;
          if (response.success !== true) {
            streamError = str(response.error) ?? "Pi rejected the initial prompt.";
            abort();
            return;
          }
          if (isObj(response.data) && response.data.disposition === "handled") {
            agentSettledSeen = true;
            closeStdin();
          }
        })
        .catch((error) => {
          if (settled || aborted) return;
          // On Windows a closed pipe can win the race with buffered stdout and
          // close. Let the close handler drain those events and preserve the
          // terminal Pi error instead of replacing it with transport noise.
          if ((error as NodeJS.ErrnoException).code === "EPIPE") return;
          streamError = error instanceof Error ? error.message : String(error);
          abort();
        });
    });
  };

  return { run };
}

export const rpcRunner: RpcRunner = createRpcRunner();
