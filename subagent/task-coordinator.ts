import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runningBackgroundWork, type BackgroundWorkItem } from "../shared/background-work.js";
import { DEFAULT_COMPLETION_BATCH_CAP_CHARS } from "../shared/completion-delivery.js";
import {
  createProcessSupervisor,
  ensurePrivateDir,
  ORPHAN_RUN_DIR_PATTERN,
  SESSION_ID_PATTERN,
  subagentOrphanDir,
} from "../shared/process-supervision.js";
import {
  buildAgentRosterText,
  buildSubagentPrompt,
  formatDuration,
  isCodemodeActive,
  resolveAgentDir as defaultResolveAgentDir,
  resolveAgentRole as defaultResolveAgentRole,
  resolveRunConfig as defaultResolveRunConfig,
  splitModelThinking,
  type AgentConfig,
} from "./roles.js";
import {
  cloneProgress,
  isObj,
  oneLine,
  rpcRunner as defaultRpcRunner,
  str,
  type LimitReason,
  type ProgressDetails,
  type RpcRunner,
  type RunLimit,
  type RunState,
  type SteerDisposition,
  type SubagentRunControl,
  type ToolTrace,
  type Usage,
} from "./rpc-runner.js";
import {
  cleanupWorktree,
  createWorktree,
  createWorktreeRepoTracker,
  DEFAULT_CLEANUP_PERIOD_DAYS,
  describeWorktreeOutcome,
  discardWorktree,
  sweepOrphanedWorktrees,
  type OrphanedWorktree,
  type WorktreeCleanupResult,
  type WorktreeRepoTracker,
  type WorktreeSweepOptions,
} from "./worktree.js";

export type {
  LimitReason,
  ProgressDetails,
  RunLimit,
  RunState,
  RunStatus,
  SteerDisposition,
  SubagentRunControl,
  ToolStatus,
  ToolTrace,
  Usage,
} from "./rpc-runner.js";

// ── Public types ──────────────────────────────────────────────────────
export type JsonObject = Record<string, unknown>;
export type TextContent = { type: "text"; text: string };

export interface PiToolResult {
  content: TextContent[];
  details?: unknown;
}

export interface PiExtensionContext {
  cwd?: string;
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "json" | "print";
  model?: {
    provider?: string;
    id?: string;
  };
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
  };
  ui?: {
    notify?: (msg: string, type?: "info" | "warning" | "error") => void;
    setStatus?: (id: string, text?: string) => void;
  };
  /** Whether project-local trust is active (pi provides this on the real ctx). */
  isProjectTrusted?: () => boolean;
}

/** Raw tool input. `agent` and `description` are required by the schema and
 * enforced in normalizeTask; they stay optional here so internal callers and
 * older test fixtures can pass partial input and get a clear runtime error. */
export interface SubagentInput {
  task: string;
  description?: string;
  agent?: string;
  cwd?: string;
  /** Internal: the settled child session a Continuation Message continues. Not a tool parameter. */
  continueSession?: string;
  id?: string;
  /** `"worktree"` runs the child in an **Isolated Worktree**; `"off"` or omitted runs it in the parent's working directory. */
  isolation?: "off" | "worktree";
}

/** Normalized task: agent and description are guaranteed by normalizeTask. */
export interface SubagentTaskItem {
  task: string;
  description: string;
  agent: string;
  cwd?: string;
  /** Internal: the settled child session a Continuation Message continues. Not a tool parameter. */
  continueSession?: string;
  id?: string;
  isolation?: "off" | "worktree";
}

/** The **Isolated Worktree** a Subagent Task ran in: unsettled while it runs, then what settling left behind. */
export type TaskWorktree =
  | { settled: false; repoCwd: string; worktreePath: string }
  | { settled: true; repoCwd: string; worktreePath: string; result: WorktreeCleanupResult };

export interface SubagentTaskRecord {
  id: string;
  /** Child session id (sub_…); child transcript id. */
  sessionId?: string;
  cwd?: string;
  parentSessionId: string;
  /** Stable Pi session file used to authorize explicit recovery after a process restart. */
  parentSessionFile?: string;
  description: string;
  agent?: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  output: string;
  startedAt: number;
  finishedAt?: number;
  controller: AbortController;
  control?: SubagentRunControl;
  notifyOnExit: boolean;
  done?: Promise<void>;
  /** The output is partial; an Isolated Worktree can still rule out continuation. */
  limitReason?: LimitReason;
  partial?: boolean;
  /** Set on a task started by a Continuation Message: the settled task it continues. */
  revivedFrom?: string;
  /** Where the child session's transcript lives, when that is not `cwd` (an isolated task continued after its worktree was removed). */
  transcriptCwd?: string;
  /** The **Isolated Worktree** the task ran in, when it was launched with `isolation: "worktree"` (ADR 0005). */
  worktree?: TaskWorktree;
  /** Latest streamed progress; the single source for status bar and menu views. */
  progress?: ProgressDetails;
  notificationPending?: boolean;
  asyncRun?: { dir: string; snapshot?: string; settled?: boolean };
}

export type BackgroundSubagentTask = SubagentTaskRecord;

export function ownsTask(
  owner: { parentSessionId?: unknown; parentSessionFile?: unknown },
  sessionId: string,
  sessionFile?: string,
): boolean {
  return sessionFile !== undefined
    ? owner.parentSessionFile === sessionFile
    : owner.parentSessionId === sessionId;
}

export interface TaskMetadataProjection {
  id: string;
  status: SubagentTaskRecord["status"];
  agent?: string;
  description?: string;
  revivedFrom?: string;
  sessionId?: string;
  cwd?: string;
  sessionFile?: string;
}

export interface SubagentRolesAdapter {
  resolveAgentDir(cwd?: string): string;
  resolveAgentRole(cwd: string, name: string, projectTrusted: boolean): AgentConfig;
  resolveRunConfig: typeof defaultResolveRunConfig;
  buildSubagentPrompt: typeof buildSubagentPrompt;
  buildAgentRosterText: typeof buildAgentRosterText;
  isCodemodeActive: typeof isCodemodeActive;
}

export interface SubagentTaskCoordinatorOptions {
  /** Backing task map; production passes the reload-safe Symbol.for global Map. */
  tasks?: Map<string, SubagentTaskRecord>;
  /** Share exit/change callbacks via Symbol.for("@bytetrue/pi-subagent.callbacks") for /reload. */
  sharedCallbacks?: boolean;
  /** RPC runner dependency; production uses rpcRunner, tests inject a fake runner. */
  rpcRunner?: Pick<RpcRunner, "run">;
  /** Role resolver dependency; defaults to ./roles.ts functions. */
  roles?: Partial<SubagentRolesAdapter>;
  /** Explicit Pi agent dir; defaults dynamically to roles.resolveAgentDir(cwd). */
  agentDir?: string;
  /** Root directory for run-<pid>-* dirs and orphan journals; defaults dynamically to subagentOrphanDir(). */
  orphanDir?: string;
  /** Root directory for Isolated Worktrees and repo markers; defaults dynamically to tmpdir(). */
  worktreeRoot?: string;
  /** Tracker for repos needing shutdown pruning; defaults to an isolated per-coordinator tracker. */
  worktreeRepoTracker?: WorktreeRepoTracker;
  /** Override for Background Work query in completion notices; defaults to shared runningBackgroundWork. */
  getRunningBackgroundWork?: (sessionId: string, sessionFile?: string) => BackgroundWorkItem[];
}

export interface LaunchSubagentRequest {
  input: SubagentInput;
  cwd: string;
  parentSessionId: string;
  parentSessionFile?: string;
  hasExplicitSessionId: boolean;
  projectTrusted: boolean;
  inheritedThinking?: string;
  inheritedModel?: string;
  codemodeActive: boolean;
  continuationOf?: SubagentTaskRecord;
  signal?: AbortSignal;
  onUpdate?: (r: PiToolResult) => void;
}

export type SteerOrContinueOptions = Omit<LaunchSubagentRequest, "input" | "continuationOf">;

export type SteerOrContinueResult =
  | { kind: "not_found" }
  | { kind: "empty_message"; task: SubagentTaskRecord }
  | {
      kind: "steered";
      task: SubagentTaskRecord;
      disposition: SteerDisposition;
      receipt: string;
      details: Record<string, unknown>;
    }
  | {
      kind: "continued";
      task: SubagentTaskRecord;
      continuedId: string;
      details: unknown;
    };

export type ProjectableTask = Pick<SubagentTaskRecord, "id" | "status"> & {
  agent?: string;
  description?: string;
  revivedFrom?: string;
  sessionId?: string;
  cwd?: string;
  transcriptCwd?: string;
  progress?: ProgressDetails;
};

export interface SubagentTaskCoordinator {
  readonly manager: SubagentTaskManager;
  orphanDir(): string;
  worktreeRoot(): string;
  resolveAgentDir(cwd?: string): string;
  projectMetadata(
    task: ProjectableTask,
    options?: { sessionFile?: string },
  ): TaskMetadataProjection;
  toMessageDetails(task: SubagentTaskRecord): Record<string, unknown>;
  toSummaryDetails(task: ProjectableTask): TaskMetadataProjection;
  formatStatus(tasks: SubagentTaskRecord[], now?: number): string | undefined;
  formatTaskStatus(task: SubagentTaskRecord, now?: number): string;
  formatExitMessage(task: SubagentTaskRecord): string;
  formatSummaryState(task: SubagentTaskRecord): string;
  publishAsyncRunStatus(task: SubagentTaskRecord, attempt?: number): boolean;
  asyncRunPointer(task: SubagentTaskRecord): string;
  asyncRunNoticeHeader(task: SubagentTaskRecord, count: number): string;
  launch(request: LaunchSubagentRequest): Promise<PiToolResult>;
  continueTask(
    task: SubagentTaskRecord,
    message: string,
    options: SteerOrContinueOptions,
  ): Promise<{ id: string; details: unknown }>;
  steerOrContinue(
    id: string,
    message: string,
    options: SteerOrContinueOptions,
  ): Promise<SteerOrContinueResult>;
  findSessionTask(
    id: string,
    parentSessionId: string,
    parentSessionFile?: string,
  ): SubagentTaskRecord | undefined;
  rehydrateTask(
    id: string,
    parentSessionId: string,
    orphanDirOverride?: string,
  ): SubagentTaskRecord | undefined;
  listInterruptedTasks(
    parentSessionId: string,
    orphanDirOverride?: string,
    parentSessionFile?: string,
  ): SubagentTaskRecord[];
  recoverOrphans(options?: { scanRunDirs?: boolean; orphanDir?: string }): Promise<void>;
  sweepWorktrees(options?: Pick<WorktreeSweepOptions, "cleanupPeriodDays" | "now">): Promise<OrphanedWorktree[]>;
  pruneWorktrees(): Promise<void>;
}

// ── Constants ─────────────────────────────────────────────────────────
const SETTLED_HISTORY_LIMIT = 100;
const SHUTDOWN_WAIT_MS = 5_000;
/** Additive status.json flag per limit reason (pi-subagents vocabulary; "interrupted" is ours). */
const LIMIT_FLAG: Record<LimitReason, string> = {
  max_turns: "turnBudgetExceeded",
  timeout: "timedOut",
  stall: "stalled",
  interrupted: "interrupted",
};
/** The role a Continuation Message launches with when the settled task carries none. */
const FALLBACK_ROLE = "general";

const SUBAGENT_TASKS_KEY = Symbol.for("@bytetrue/pi-subagent.tasks");
const CALLBACKS_KEY = Symbol.for("@bytetrue/pi-subagent.callbacks");
const globalStore = globalThis as unknown as Record<
  symbol,
  Map<string, SubagentTaskRecord> | undefined
>;
const callbacksGlobal = globalThis as unknown as Record<symbol, ManagerCallbacks | undefined>;
const sharedCallbacks: ManagerCallbacks = (callbacksGlobal[CALLBACKS_KEY] ??= {});

// ── Shared utilities ──────────────────────────────────────────────────

function fmtNum(n: number): string {
  if (!n) return "0";
  if (Math.abs(n) < 1000) return `${n}`;
  if (Math.abs(n) < 1000000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1000000).toFixed(1)}m`;
}

function fmtUsage(u: Usage, m?: string): string {
  const p: string[] = [];
  if (u.turns) p.push(`${u.turns}t`);
  if (u.input) p.push(`↑${fmtNum(u.input)}`);
  if (u.output) p.push(`↓${fmtNum(u.output)}`);
  if (u.cost) p.push(`$${u.cost.toFixed(3)}`);
  if (u.ctxTokens) p.push(`ctx:${fmtNum(u.ctxTokens)}`);
  if (m) p.push(m);
  return p.join(" ");
}

function modelLabel(r: RunState): string | undefined {
  const { model, thinking } = splitModelThinking(r.model, r.thinking);
  if (!model) return undefined;
  return thinking && thinking !== "off" ? `${model}(${thinking})` : model;
}

function toolArgs(t: ToolTrace): JsonObject {
  if (!t.args) return {};
  try {
    const p = JSON.parse(t.args);
    return isObj(p) ? p : {};
  } catch {
    return {};
  }
}

function toolBrief(t: ToolTrace): string {
  const a = toolArgs(t);
  if (t.name === "read") return `read: ${oneLine(a.path || a.file_path, 80)}`;
  if (t.name === "bash") return `bash: ${oneLine(a.command, 60)}`;
  if (t.name === "write") return `write: ${oneLine(a.path || a.file_path, 80)}`;
  if (t.name === "edit") return `edit: ${oneLine(a.path || a.file_path, 80)}`;
  if (t.name === "grep") return `grep: ${oneLine(a.pattern, 50)}`;
  if (t.name === "find") return `find: ${oneLine(a.pattern || "*", 50)}`;
  if (t.name === "web_search") return `search: ${oneLine(a.query, 50)}`;
  if (t.name === "web_fetch") return `fetch: ${oneLine(a.url, 60)}`;
  return oneLine(t.name, 50);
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

/** Writes JSON through a sibling temporary file, so a reader never sees a half-written file. */
function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = path + ".tmp";
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

/** Parses a JSON object file; undefined when missing, unreadable, or not an object. */
function readJsonFile(path: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObj(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function formatSteerReceipt(taskId: string, disposition: SteerDisposition): string {
  if (disposition === "delivered") return `Delivered steering to ${taskId}.`;
  if (disposition === "handled") return `Steering handled by ${taskId}.`;
  return `Steering queued for ${taskId}; delivery was not observed within 3 seconds. The model may not have consumed it yet.`;
}

// ── Session log resolution ────────────────────────────────────────────
// Session-dir listing cache, keyed by directory. Without the cache each projection
// is a synchronous readdir over a directory that grows with every session pi ever wrote.
// pi only appends new files there, so the directory mtime is a sound freshness check.
const sessionDirListings = new Map<string, { mtimeMs: number; files: string[] }>();

function listSessionDir(dir: string): string[] | undefined {
  try {
    const mtimeMs = statSync(dir).mtimeMs;
    const cached = sessionDirListings.get(dir);
    if (cached && cached.mtimeMs === mtimeMs) return cached.files;
    const files = readdirSync(dir);
    sessionDirListings.set(dir, { mtimeMs, files });
    return files;
  } catch {
    sessionDirListings.delete(dir);
    return undefined;
  }
}

/**
 * Where pi persisted the child's session: `<agentDir>/sessions/<encoded cwd>/<ts>_<sessionId>.jsonl`.
 * Mirrors pi's getDefaultSessionDirPath (not exported). The full model behaviour history lives there.
 */
export function sessionLogPath(
  run: Pick<RunState, "cwd" | "sessionId" | "agentDir">,
): string | undefined {
  if (!run.cwd) return undefined;
  const agentDir = run.agentDir ?? defaultResolveAgentDir(run.cwd);
  const safe = (path: string) =>
    `--${resolve(path)
      .replace(/^[/\\]/, "")
      .replace(/[/\\:]/g, "-")}--`;
  const suffix = `_${run.sessionId}.jsonl`;
  // The child writes its session under the cwd its own process reports, which is the
  // resolved path. A project reached through a symlink (macOS /var -> /private/var, or
  // /tmp) therefore lists under a directory name this side never computes, so try the
  // real path too. Lexical first: it is the caller's own spelling.
  const candidates = [safe(run.cwd)];
  try {
    const real = safe(realpathSync(run.cwd));
    if (!candidates.includes(real)) candidates.push(real);
  } catch {
    // A missing or unreadable cwd has no real path; the lexical one is all there is.
  }
  // Sessions are named `<timestamp>_<sessionId>.jsonl`; when several files share a
  // session id, the newest timestamp wins rather than readdir order.
  for (const name of candidates) {
    const dir = join(agentDir, "sessions", name);
    const files = listSessionDir(dir);
    if (!files) continue;
    let best: string | undefined;
    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      if (best === undefined || file > best) best = file;
    }
    if (best) return join(dir, best);
  }
  return undefined;
}

// ── Normalization & worktree helpers ──────────────────────────────────
function assertSessionIdShape(value: string, field: "continueSession" | "id"): void {
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new Error(
      field === "continueSession"
        ? 'Invalid "continueSession": expected a session id or partial UUID (letters, digits, - or _; max 128 chars).'
        : 'Invalid "id": expected letters, digits, - or _ (max 128 chars).',
    );
  }
}

const TOOL_PARAMETERS = ["task", "agent", "description", "cwd", "isolation"];
const BUDGET_PARAMETERS = ["maxTurns", "timeoutMs", "stallTimeoutMs"] as const;
const KNOWN_INPUT_FIELDS = new Set([...TOOL_PARAMETERS, "continueSession", "id"]);

export function normalizeTask(input: SubagentInput): SubagentTaskItem {
  const task = String(input.task || "").trim();
  if (!task) throw new Error("No task specified. Provide 'task' with the prompt to execute.");
  const agent = (str(input.agent) ?? "").trim();
  if (!agent)
    throw new Error(
      "'agent' is required: pass the name of a role from the roster in the system prompt.",
    );
  const description = (str(input.description) ?? "").trim();
  if (!description)
    throw new Error("'description' is required: pass a short 3-5 word label for the task.");
  const unknown = Object.keys(input).filter((key) => !KNOWN_INPUT_FIELDS.has(key));
  if (unknown.length > 0) {
    if (unknown.includes("resume")) {
      throw new Error(
        '"resume" is not a parameter of this tool: to continue a settled task, send a Continuation Message with subagent_steer({ id, message }).',
      );
    }
    if (unknown.includes("worktree")) {
      throw new Error(
        '"worktree" is not a parameter of this tool: pass isolation: "worktree" to run the child in an isolated git worktree.',
      );
    }
    const budgetKeys = BUDGET_PARAMETERS.filter((key) => unknown.includes(key));
    if (budgetKeys.length > 0) {
      const label =
        budgetKeys.length === 1
          ? `"${budgetKeys[0]}" is not a parameter of this tool`
          : `${budgetKeys.map((key) => `"${key}"`).join(", ")} are not parameters of this tool`;
      throw new Error(
        `${label}: budgets and the stall watchdog threshold belong strictly in the role's Markdown frontmatter (via .pi/agents/, ~/.pi/agent/agents/, or /subagent-config); children have no default turn or wall-clock cap and keep a 10-minute stall watchdog unless the role overrides it. Omit ${budgetKeys.length === 1 ? "it" : "them"} and retry.`,
      );
    }
    if (unknown.includes("tools")) {
      throw new Error(
        "\"tools\" is not a parameter of this tool: tool access is defined by the role's Markdown frontmatter. Choose a role from the roster ('explore' for read-only search, 'general' for full tools, or a custom role) and omit \"tools\".",
      );
    }
    throw new Error(
      `Unknown parameter${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Valid parameters: ${TOOL_PARAMETERS.join(", ")}.`,
    );
  }
  let isolation: SubagentTaskItem["isolation"];
  if (input.isolation !== undefined) {
    if (input.isolation !== "off" && input.isolation !== "worktree") {
      throw new Error(
        `'isolation' accepts "off" or "worktree", not ${JSON.stringify(input.isolation)}.`,
      );
    }
    isolation = input.isolation;
  }
  const continueSession =
    input.continueSession !== undefined ? (str(input.continueSession) ?? "") : "";
  if (continueSession) {
    assertSessionIdShape(continueSession, "continueSession");
    if (!continueSession.startsWith("sub_"))
      throw new Error(
        'Invalid "continueSession": only subagent sessions (id starting with "sub_") can be continued.',
      );
  }
  const id = input.id !== undefined ? (str(input.id) ?? "") : "";
  if (id) assertSessionIdShape(id, "id");
  if (continueSession && id) {
    throw new Error("Pass either 'continueSession' or 'id', not both.");
  }
  return {
    task,
    description: oneLine(description, 80),
    agent,
    cwd: input.cwd,
    continueSession: continueSession || undefined,
    id: id || undefined,
    isolation,
  };
}

export function describeTask(item: SubagentTaskItem): string {
  return item.description || oneLine(item.task, 60);
}

/** What a child is told before its task when it runs in an **Isolated Worktree** (ADR 0005). */
function isolationNote(repoCwd: string, workPath: string): string {
  return [
    `You are working in an isolated git worktree at ${workPath}, a temporary copy of the repository made for this task.`,
    `Other agents may be editing the main checkout at ${repoCwd} at the same time, so work only inside the worktree, even if other instructions name the main checkout.`,
    "The worktree is removed when you finish: commit what you want kept; anything left uncommitted is preserved on a branch.",
  ].join("\n");
}

/** Why a task that ran in an **Isolated Worktree** cannot be continued, or undefined when it can (ADR 0005). */
function continuationRefusal({ id: taskId, worktree }: SubagentTaskRecord): string | undefined {
  if (!worktree) return undefined;
  if (!worktree.settled) {
    return `Cannot continue task ${taskId}: its worktree at ${worktree.worktreePath} was never settled because the parent exited mid-run. Inspect it, then start a new task.`;
  }
  const { result } = worktree;
  if (result.kind === "clean") return undefined;
  if (result.kind === "branch") {
    return `Cannot continue task ${taskId}: its worktree no longer exists; its work is on branch ${result.branch}. Land the branch, then start a new task.`;
  }
  if (result.kind === "vanished") {
    return `Cannot continue task ${taskId}: its worktree at ${result.path} was already gone when it settled, so its changes were never inspected. Check for a pi-agent-* branch, then start a new task.`;
  }
  const landed = result.branch
    ? ` Its work is on branch ${result.branch}; land the branch, then start a new task.`
    : " Inspect it, then start a new task.";
  return `Cannot continue task ${taskId}: its worktree at ${result.path} was kept because ${result.error}.${landed}`;
}

function limitedTaskStatus(task: SubagentTaskRecord): string {
  return `failed (${task.limitReason}) — partial output available; ${continuationRefusal(task) ?? "continue with subagent_steer"}`;
}

function limitNotice(task: SubagentTaskRecord, reason: string): string {
  const advice =
    continuationRefusal(task) ??
    `To continue from where it left off, call: subagent_steer({ id: ${JSON.stringify(task.id)}, message: "Continue remaining work" })`;
  return `⚠️ [Subagent task ${task.id} failed: ${reason} — partial output available]\n💡 ${advice}`;
}

// ── Session ownership lease ───────────────────────────────────────────
/** Persist parent ownership and serialize every writer of a child transcript. */
export function acquireSubagentSession(
  cwd: string,
  agentDir: string,
  sessionId: string,
  parentSessionId: string,
  isContinuation: boolean,
  /** The child's original cwd when the continuation runs somewhere else; ownership and the transcript stay there. */
  continueFromCwd?: string,
  parentSessionFile?: string,
): { release: () => void; sessionFile?: string } {
  assertSessionIdShape(sessionId, isContinuation ? "continueSession" : "id");
  const dir = join(agentDir, "subagent-sessions");
  if (!ensurePrivateDir(dir))
    throw new Error("Cannot create private subagent session state: " + dir);
  const ownerPath = join(dir, sessionId + ".json");
  const lockPath = join(dir, sessionId + ".lock");
  const token = JSON.stringify({
    pid: process.pid,
    token: randomBytes(16).toString("hex"),
  });
  try {
    writeFileSync(lockPath, token, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(
      "Subagent session is in use or has a crash lock. After confirming its parent and child have exited, remove: " +
        lockPath,
    );
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (readFileSync(lockPath, "utf8") === token) rmSync(lockPath);
    } catch {}
  };
  try {
    if (!isContinuation) {
      writeFileSync(
        ownerPath,
        JSON.stringify({ parentSessionId, parentSessionFile, cwd: resolve(cwd) }),
        { flag: "wx", mode: 0o600 },
      );
      return { release };
    }
    let owner: unknown;
    try {
      owner = JSON.parse(readFileSync(ownerPath, "utf8"));
    } catch {
      throw new Error(
        "Cannot verify ownership of this child session. Older untracked sessions must be read as history; start a new child.",
      );
    }
    if (!isObj(owner) || !ownsTask(owner, parentSessionId, parentSessionFile)) {
      throw new Error("Cannot resume a child belonging to another parent session.");
    }
    const originalCwd = continueFromCwd ?? cwd;
    if (owner.cwd !== resolve(originalCwd))
      throw new Error("Resume must use the child's original cwd: " + String(owner.cwd));
    const sessionFile = sessionLogPath({ cwd: originalCwd, sessionId, agentDir });
    if (!sessionFile) throw new Error("The owned child session has no transcript to resume.");
    return { release, sessionFile };
  } catch (error) {
    release();
    throw error;
  }
}

// ── Task manager ──────────────────────────────────────────────────────
interface ManagerCallbacks {
  onExit?: (task: SubagentTaskRecord) => void;
  onChange?: (task?: SubagentTaskRecord) => void;
}

export class SubagentTaskManager {
  constructor(
    private readonly tasks: Map<string, SubagentTaskRecord> = new Map(),
    private readonly sharedCallbacksEnabled = false,
  ) {}
  private localOnExit?: (task: SubagentTaskRecord) => void;
  private localOnChange?: (task?: SubagentTaskRecord) => void;

  init(
    onExit: (task: SubagentTaskRecord) => void,
    onChange?: (task?: SubagentTaskRecord) => void,
  ): void {
    if (this.sharedCallbacksEnabled) {
      sharedCallbacks.onExit = onExit;
      sharedCallbacks.onChange = onChange;
    } else {
      this.localOnExit = onExit;
      this.localOnChange = onChange;
    }
  }

  private get exitHandler() {
    return this.sharedCallbacksEnabled ? sharedCallbacks.onExit : this.localOnExit;
  }

  private get changeHandler() {
    return this.sharedCallbacksEnabled ? sharedCallbacks.onChange : this.localOnChange;
  }

  register(task: SubagentTaskRecord): void {
    this.tasks.set(task.id, task);
    this.emitChange(task);
  }

  get(id: string): SubagentTaskRecord | undefined {
    return this.tasks.get(id);
  }

  async steer(id: string, message: string): Promise<SteerDisposition> {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") {
      throw new Error(
        `Subagent task "${id}" is not running; send a Continuation Message with subagent_steer instead.`,
      );
    }
    const text = message.trim();
    if (!text) throw new Error("Steering message must not be empty.");
    if (!task.control) throw new Error(`Subagent task "${id}" has no active RPC control channel.`);
    const wrapped = [
      "Mid-run steering from the parent orchestrator:",
      "",
      text,
      "",
      "Incorporate this guidance at the next safe point. Do not restart the task unless explicitly requested.",
    ].join("\n");
    return task.control.steer(wrapped);
  }

  stop(id: string): boolean {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return false;
    t.controller.abort();
    t.status = "cancelled";
    t.finishedAt = Date.now();
    this.emitChange(t);
    return true;
  }

  setProgress(id: string, progress: ProgressDetails): void {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return;
    t.progress = progress;
    this.emitChange(t);
  }

  complete(
    id: string,
    output: string,
    failed: boolean,
    cancelled = false,
    limit?: RunLimit,
    progress?: ProgressDetails,
  ): void {
    const t = this.tasks.get(id);
    if (!t) return;
    if (progress) t.progress = cloneProgress(progress);
    t.status = cancelled ? "cancelled" : failed ? "failed" : "succeeded";
    if (limit) {
      t.limitReason = limit.reason;
      t.partial = true;
      const notice = limitNotice(t, limit.text);
      output = output ? `${output}\n\n---\n${notice}` : notice;
    }
    t.output = output;
    t.finishedAt = Date.now();
    delete t.control;
    if (t.asyncRun) t.asyncRun.settled = true;
    this.emitChange(t);
    if (t.notifyOnExit) {
      t.notificationPending = true;
      try {
        this.exitHandler?.(t);
      } catch {}
    }
    this.pruneSettledHistory();
  }

  notificationDelivered(id: string): void {
    const task = this.tasks.get(id);
    if (task) task.notificationPending = false;
    this.pruneSettledHistory();
  }

  private pruneSettledHistory(): void {
    const removable = Array.from(this.tasks.values())
      .filter(
        (task) =>
          task.status !== "running" && (!task.notifyOnExit || task.notificationPending === false),
      )
      .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    for (const task of removable.slice(0, -SETTLED_HISTORY_LIMIT)) {
      this.tasks.delete(task.id);
    }
  }

  list(parentSessionId?: string): SubagentTaskRecord[] {
    return Array.from(this.tasks.values())
      .filter((t) => !parentSessionId || t.parentSessionId === parentSessionId)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  getRunningCount(parentSessionId?: string): number {
    return Array.from(this.tasks.values()).filter(
      (t) => (!parentSessionId || t.parentSessionId === parentSessionId) && t.status === "running",
    ).length;
  }

  async clearSession(
    parentSessionId: string,
    onDrained?: () => void,
    parentSessionFile?: string,
  ): Promise<void> {
    const sessionTasks = Array.from(this.tasks.values()).filter((t) =>
      ownsTask(t, parentSessionId, parentSessionFile),
    );
    for (const t of sessionTasks) {
      if (!onDrained) t.notifyOnExit = false;
      if (t.status === "running") this.stop(t.id);
      if (!onDrained) this.tasks.delete(t.id);
    }
    await Promise.all(
      sessionTasks.map(
        (t) =>
          new Promise<void>((resolveDone) => {
            const timer = setTimeout(resolveDone, SHUTDOWN_WAIT_MS);
            timer.unref?.();
            void (t.done ?? Promise.resolve())
              .catch(() => {})
              .then(() => {
                clearTimeout(timer);
                resolveDone();
              });
          }),
      ),
    );
    onDrained?.();
    for (const t of sessionTasks) {
      if (!onDrained || !t.notifyOnExit || t.notificationPending === false) {
        this.tasks.delete(t.id);
      }
    }
    this.emitChange();
  }

  private emitChange(task?: SubagentTaskRecord): void {
    try {
      this.changeHandler?.(task);
    } catch {}
  }
}

// ── Canonical projections ─────────────────────────────────────────────
/**
 * Single canonical metadata projection shared across launch details, message details,
 * summary details, `subagent_status`, `/subagent`, `status.json`, and Completion Notices.
 */
export function projectTaskMetadata(
  task: ProjectableTask,
  options?: { agentDir?: string; sessionFile?: string },
): TaskMetadataProjection {
  const run = task.progress?.run;
  const sessionId = run?.sessionId || task.sessionId;
  const cwd = run?.cwd || task.cwd;
  const transcriptCwd = task.transcriptCwd ?? cwd;
  const agentDir = options?.agentDir ?? run?.agentDir;
  const sessionFile =
    options?.sessionFile ??
    (sessionId && transcriptCwd
      ? sessionLogPath({ sessionId, cwd: transcriptCwd, agentDir })
      : undefined);
  return {
    id: task.id,
    status: task.status,
    ...(task.agent ? { agent: task.agent } : {}),
    ...(task.description ? { description: task.description } : {}),
    ...(task.revivedFrom ? { revivedFrom: task.revivedFrom } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  };
}

function asyncRunOutcome(task: SubagentTaskRecord): "completed" | "failed" | "stopped" {
  return task.status === "succeeded"
    ? "completed"
    : task.status === "failed"
      ? "failed"
      : "stopped";
}

export function toMessageDetails(
  task: SubagentTaskRecord,
  agentDir?: string,
): Record<string, unknown> {
  const {
    controller: _controller,
    control: _control,
    done: _done,
    notifyOnExit: _notifyOnExit,
    notificationPending: _notificationPending,
    parentSessionFile: _parentSessionFile,
    progress: _progress,
    asyncRun: _asyncRun,
    ...safe
  } = task;
  const meta = projectTaskMetadata(task, { agentDir });
  return {
    ...safe,
    ...meta,
  };
}

export function toSummaryDetails(task: ProjectableTask, agentDir?: string): TaskMetadataProjection {
  return projectTaskMetadata(task, { agentDir });
}

export function formatSubagentStatus(
  tasks: SubagentTaskRecord[],
  now = Date.now(),
): string | undefined {
  const running = tasks.filter((t) => t.status === "running");
  if (running.length === 0) return undefined;
  const sorted = [...running].sort((a, b) => a.startedAt - b.startedAt);
  const parts = sorted
    .slice(0, 3)
    .map((t) => `${t.agent ?? "subagent"} ${formatDuration(Math.max(0, now - t.startedAt))}`);
  const rest = running.length - parts.length;
  if (rest > 0) parts.push(`+${rest} more`);
  return `sub:${running.length} · ${parts.join(" · ")}`;
}

export function formatSubagentTaskStatus(
  task: SubagentTaskRecord,
  now = Date.now(),
  agentDir?: string,
): string {
  const meta = projectTaskMetadata(task, { agentDir });
  const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? now) - task.startedAt));
  const status = task.limitReason ? limitedTaskStatus(task) : meta.status;
  const lines = [
    `[${meta.id}] ${meta.agent ?? "subagent"} · ${status} · ${elapsed}`,
    `Task: ${meta.description ?? task.description}`,
  ];
  const run = task.progress?.run;
  if (!run) {
    lines.push("(no progress yet)");
    if (meta.sessionFile) lines.push(`⎘ session log: ${meta.sessionFile}`);
    return lines.join("\n");
  }
  const active = run.tools.find((t) => t.status === "running");
  const usage = fmtUsage(run.usage, modelLabel(run));
  const parts = [
    active ? `current: ${toolBrief(active)}` : undefined,
    run.usage.turns ? `turn ${run.usage.turns}` : undefined,
    usage || undefined,
  ].filter((p): p is string => Boolean(p));
  if (parts.length) lines.push(parts.join(" · "));
  const recent = run.tools.slice(-5);
  if (recent.length) {
    lines.push("Recent tools:");
    for (const t of recent) {
      const icon = t.status === "running" ? "▸" : t.status === "failed" ? "✗" : "✓";
      lines.push(`  ${icon} ${toolBrief(t)}`);
    }
  }
  if (meta.sessionFile) lines.push(`⎘ session log: ${meta.sessionFile}`);
  return lines.join("\n");
}

export function formatSubagentExitMessage(
  task: BackgroundSubagentTask,
  options?: {
    agentDir?: string;
    getRunningBackgroundWork?: (sessionId: string, sessionFile?: string) => BackgroundWorkItem[];
  },
): string {
  const meta = projectTaskMetadata(task, { agentDir: options?.agentDir });
  const state = meta.status === "succeeded" ? "completed" : meta.status;
  const body: string[] = [
    task.output.trim() ? task.output : "Subagent completed without a text response.",
  ];
  const work = (options?.getRunningBackgroundWork ?? runningBackgroundWork)(
    task.parentSessionId,
    task.parentSessionFile,
  );
  if (work.length > 0) {
    body.push(
      [
        "Background work still running:",
        ...work.map((item) => `- ${item.kind} (${item.id}): ${oneLine(item.label, 100)}`),
      ].join("\n"),
    );
  }
  body.push("Background tasks started by the child, if any, stop when its process exits.");
  if (meta.sessionFile) {
    body.push(
      `Session log (full model behaviour history):\n- ${task.progress?.run.agent ?? meta.agent ?? "subagent"}: ${meta.sessionFile}`,
    );
  }
  const sessionId = meta.sessionId ?? task.id;
  return `<subagent sessionID="${escapeAttribute(sessionId)}" state="${state}" description="${escapeAttribute(meta.description ?? task.description)}">\n${body.join("\n\n")}\n</subagent>`;
}

// ── Run directories & interrupted-run recovery ────────────────────────
type ContinuationRecord = Pick<
  SubagentTaskRecord,
  | "parentSessionId"
  | "parentSessionFile"
  | "sessionId"
  | "cwd"
  | "description"
  | "agent"
  | "startedAt"
  | "worktree"
  | "transcriptCwd"
> & { taskId: string; agentDir?: string };

function continuationRecordPath(runDir: string): string {
  return join(runDir, "continuation.json");
}

function finalizeInterruptedRun(runDir: string): void {
  const statusPath = join(runDir, "status.json");
  let status: Record<string, unknown>;
  try {
    status = JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!isObj(status) || status.state !== "running") return;
  writeJsonAtomic(statusPath, {
    ...status,
    state: "failed",
    partial: true,
    limitReason: "interrupted",
    endedAt: Date.now(),
  });
}

// ── Coordinator factory ───────────────────────────────────────────────
export function createTaskCoordinator(
  options: SubagentTaskCoordinatorOptions = {},
): SubagentTaskCoordinator {
  const manager = new SubagentTaskManager(
    options.tasks ?? new Map(),
    options.sharedCallbacks ?? false,
  );
  const runner = options.rpcRunner ?? defaultRpcRunner;
  const roles: SubagentRolesAdapter = {
    resolveAgentDir: options.roles?.resolveAgentDir ?? defaultResolveAgentDir,
    resolveAgentRole: options.roles?.resolveAgentRole ?? defaultResolveAgentRole,
    resolveRunConfig: options.roles?.resolveRunConfig ?? defaultResolveRunConfig,
    buildSubagentPrompt: options.roles?.buildSubagentPrompt ?? buildSubagentPrompt,
    buildAgentRosterText: options.roles?.buildAgentRosterText ?? buildAgentRosterText,
    isCodemodeActive: options.roles?.isCodemodeActive ?? isCodemodeActive,
  };
  const resolveOrphanDir = (): string => options.orphanDir ?? subagentOrphanDir();
  const resolveWorktreeRoot = (): string => options.worktreeRoot ?? tmpdir();
  const worktreeRepoTracker = options.worktreeRepoTracker ?? createWorktreeRepoTracker();
  const resolveTaskAgentDir = (cwd?: string): string =>
    options.agentDir ?? roles.resolveAgentDir(cwd);
  const getRunningWork = options.getRunningBackgroundWork ?? runningBackgroundWork;
  const activeStatusRetries = new Set<string>();

  const projectMetadata: SubagentTaskCoordinator["projectMetadata"] = (task, projectOptions) =>
    projectTaskMetadata(task, {
      agentDir: options.agentDir,
      sessionFile: projectOptions?.sessionFile,
    });

  const publishAsyncRunStatus = (task: SubagentTaskRecord, attempt = 0): boolean => {
    if (!task.asyncRun || task.limitReason === "interrupted") return false;
    const outcome = asyncRunOutcome(task);
    const state = !task.asyncRun.settled
      ? "running"
      : outcome === "completed"
        ? "complete"
        : outcome;
    const meta = projectMetadata(task);
    const limitFlags: Record<string, unknown> = {};
    if (task.limitReason) {
      limitFlags.partial = true;
      limitFlags.limitReason = task.limitReason;
      limitFlags[LIMIT_FLAG[task.limitReason]] = true;
    }
    const status: JsonObject = {
      state,
      steps: [{ agent: meta.agent ?? "subagent", sessionFile: meta.sessionFile }],
      pid: process.pid,
      ...limitFlags,
      ...(meta.revivedFrom && { revivedFrom: meta.revivedFrom }),
    };
    const snapshot = JSON.stringify(status);
    if (snapshot === task.asyncRun.snapshot) return Boolean(meta.sessionFile);
    if (attempt === 0 && activeStatusRetries.has(task.id)) return false;
    try {
      writeJsonAtomic(join(task.asyncRun.dir, "status.json"), status);
      activeStatusRetries.delete(task.id);
      task.asyncRun.snapshot = snapshot;
      return Boolean(meta.sessionFile);
    } catch (error) {
      if (task.asyncRun.settled) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt < 5 && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
          activeStatusRetries.add(task.id);
          setTimeout(() => publishAsyncRunStatus(task, attempt + 1), 50 * 2 ** attempt);
        } else {
          activeStatusRetries.delete(task.id);
          console.warn(`Could not publish final status for ${task.id}:`, error);
        }
      }
      return false;
    }
  };

  const asyncRunPointer = (task: SubagentTaskRecord): string => {
    if (!task.asyncRun) return "";
    const file = projectMetadata(task).sessionFile;
    return (
      [
        "Retention-managed async directory: " + task.asyncRun.dir,
        ...(file && !/[\r\n]/.test(file) && file.length < DEFAULT_COMPLETION_BATCH_CAP_CHARS / 2
          ? ["Session file: " + file]
          : []),
      ].join("\n") + "\n"
    );
  };

  const asyncRunNoticeHeader = (task: SubagentTaskRecord, count: number): string =>
    count > 1
      ? "Background tasks completed (" + count + "):"
      : "Background task " + asyncRunOutcome(task) + ": **" + task.id + "**";

  const writeContinuationRecord = (runDir: string, task: SubagentTaskRecord): void => {
    const record: ContinuationRecord = {
      taskId: task.id,
      agentDir: resolveTaskAgentDir(task.transcriptCwd ?? task.cwd),
      parentSessionId: task.parentSessionId,
      parentSessionFile: task.parentSessionFile,
      sessionId: task.sessionId,
      cwd: task.cwd,
      description: task.description,
      agent: task.agent,
      startedAt: task.startedAt,
      worktree: task.worktree,
      transcriptCwd: task.transcriptCwd,
    };
    writeJsonAtomic(continuationRecordPath(runDir), record);
  };

  function* interruptedTasks(
    parentSessionId: string,
    orphanDir: string,
    taskId?: string,
    parentSessionFile?: string,
  ): Generator<SubagentTaskRecord> {
    let entries: string[];
    try {
      entries = readdirSync(orphanDir);
    } catch {
      return;
    }
    const activeAgentDir = resolveTaskAgentDir();
    for (const name of entries) {
      if (!ORPHAN_RUN_DIR_PATTERN.test(name)) continue;
      const runDir = join(orphanDir, name);
      const sidecar = readJsonFile(continuationRecordPath(runDir)) as
        | Partial<ContinuationRecord>
        | undefined;
      if (!sidecar || typeof sidecar.parentSessionId !== "string") continue;
      if (!ownsTask(sidecar, parentSessionId, parentSessionFile)) continue;
      if (sidecar.agentDir && sidecar.agentDir !== activeAgentDir) continue;
      const id = sidecar.taskId;
      if (
        typeof id !== "string" ||
        !SESSION_ID_PATTERN.test(id) ||
        (taskId !== undefined && id !== taskId)
      ) {
        continue;
      }
      if (
        typeof sidecar.sessionId !== "string" ||
        !sidecar.sessionId.startsWith("sub_") ||
        !SESSION_ID_PATTERN.test(sidecar.sessionId)
      ) {
        continue;
      }
      const status = readJsonFile(join(runDir, "status.json"));
      const interrupted = status?.state === "failed" && status.limitReason === "interrupted";
      const stopped = status?.state === "stopped";
      if (!interrupted && !stopped) continue;
      const record: SubagentTaskRecord = {
        id,
        parentSessionId: sidecar.parentSessionId,
        parentSessionFile:
          typeof sidecar.parentSessionFile === "string" ? sidecar.parentSessionFile : undefined,
        sessionId: sidecar.sessionId,
        cwd: typeof sidecar.cwd === "string" ? sidecar.cwd : undefined,
        description:
          typeof sidecar.description === "string" ? sidecar.description : "Interrupted task",
        agent: typeof sidecar.agent === "string" ? sidecar.agent : undefined,
        status: stopped ? "cancelled" : "failed",
        output: "",
        startedAt: typeof sidecar.startedAt === "number" ? sidecar.startedAt : Date.now(),
        finishedAt: typeof status.endedAt === "number" ? status.endedAt : undefined,
        controller: new AbortController(),
        notifyOnExit: true,
        notificationPending: false,
        done: Promise.resolve(),
        ...(interrupted ? { limitReason: "interrupted" as const, partial: true } : {}),
        worktree:
          isObj(sidecar.worktree) &&
          typeof sidecar.worktree.repoCwd === "string" &&
          typeof sidecar.worktree.worktreePath === "string"
            ? {
                settled: false,
                repoCwd: sidecar.worktree.repoCwd,
                worktreePath: sidecar.worktree.worktreePath,
              }
            : undefined,
        transcriptCwd:
          typeof sidecar.transcriptCwd === "string" ? sidecar.transcriptCwd : undefined,
        asyncRun: { dir: runDir, settled: true },
      };
      if (interrupted)
        record.output = limitNotice(record, "interrupted when the parent process exited");
      yield record;
    }
  }

  const rehydrateTask = (
    id: string,
    parentSessionId: string,
    orphanDirOverride?: string,
    parentSessionFile?: string,
  ): SubagentTaskRecord | undefined => {
    for (const record of interruptedTasks(
      parentSessionId,
      orphanDirOverride ?? resolveOrphanDir(),
      id,
      parentSessionFile,
    )) {
      manager.register(record);
      return record;
    }
    return undefined;
  };

  const findSessionTask = (
    id: string,
    parentSessionId: string,
    parentSessionFile?: string,
  ): SubagentTaskRecord | undefined => {
    if (!id) return undefined;
    const task =
      manager.get(id) ?? rehydrateTask(id, parentSessionId, undefined, parentSessionFile);
    return task && ownsTask(task, parentSessionId, parentSessionFile) ? task : undefined;
  };

  const launch = async (request: LaunchSubagentRequest): Promise<PiToolResult> => {
    const {
      cwd,
      parentSessionId,
      hasExplicitSessionId,
      projectTrusted,
      inheritedThinking,
      inheritedModel,
      codemodeActive,
      continuationOf,
      parentSessionFile,
    } = request;

    const cleanInput: SubagentInput = { ...request.input };
    delete cleanInput.id;
    const item = normalizeTask(cleanInput);
    const agentCfg = roles.resolveAgentRole(cwd, item.agent, projectTrusted);

    if (item.continueSession && !hasExplicitSessionId) {
      throw new Error("Cannot verify resume ownership without a parent session id.");
    }

    const childSessionId =
      item.continueSession || item.id || `sub_${randomBytes(6).toString("hex")}`;
    const launchCwd = item.cwd ? resolve(cwd, item.cwd) : cwd;
    const taskId = `sub_${randomBytes(6).toString("hex")}`;

    const worktree =
      item.isolation === "worktree"
        ? await createWorktree(launchCwd, taskId, {
            worktreeRoot: resolveWorktreeRoot(),
            repoTracker: worktreeRepoTracker,
          })
        : undefined;
    const childCwd = worktree ? worktree.workPath : launchCwd;
    const effectiveTask =
      worktree && !item.continueSession
        ? `${isolationNote(launchCwd, childCwd)}\n\n${item.task}`
        : item.task;
    const effectiveCwd =
      worktree && !item.continueSession ? childCwd : item.cwd ? resolve(cwd, item.cwd) : undefined;

    const continueFromCwd = continuationOf?.transcriptCwd;
    let lease: ReturnType<typeof acquireSubagentSession>;
    try {
      lease = acquireSubagentSession(
        childCwd,
        resolveTaskAgentDir(childCwd),
        childSessionId,
        parentSessionId,
        Boolean(item.continueSession),
        continueFromCwd,
        parentSessionFile,
      );
    } catch (error) {
      const leftover = worktree ? await discardWorktree(launchCwd, worktree.path) : undefined;
      const reason = error instanceof Error ? error.message : String(error);
      throw leftover && worktree
        ? new Error(
            `${reason} (the unused worktree at ${worktree.path} could not be removed: ${leftover})`,
          )
        : error;
    }

    const controller = new AbortController();
    const record: SubagentTaskRecord = {
      id: taskId,
      sessionId: childSessionId,
      parentSessionId,
      parentSessionFile,
      description: describeTask(item),
      agent: item.agent,
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller,
      notifyOnExit: true,
      done: Promise.resolve(),
      cwd: childCwd,
      revivedFrom: continuationOf?.id,
    };

    if (worktree) {
      record.worktree = {
        settled: false,
        repoCwd: launchCwd,
        worktreePath: worktree.path,
      };
      record.transcriptCwd = childCwd;
    }
    if (continueFromCwd) record.transcriptCwd = continueFromCwd;

    const settleWorktree = async (): Promise<WorktreeCleanupResult | undefined> => {
      if (!worktree || !record.worktree || record.worktree.settled) return undefined;
      const result = await cleanupWorktree(launchCwd, worktree, describeTask(item));
      record.worktree = {
        settled: true,
        repoCwd: launchCwd,
        worktreePath: worktree.path,
        result,
      };
      return result;
    };

    try {
      const orphanDir = resolveOrphanDir();
      if (ensurePrivateDir(orphanDir)) {
        const dir = mkdtempSync(join(orphanDir, `run-${process.pid}-`));
        if (/[\r\n]/.test(dir)) rmSync(dir, { recursive: true });
        else {
          record.asyncRun = { dir };
          writeContinuationRecord(dir, record);
        }
      }
    } catch {}
    manager.register(record);

    const runCfg = roles.resolveRunConfig(
      { ...item, cwd: effectiveCwd, id: childSessionId },
      agentCfg,
      inheritedThinking,
      inheritedModel,
      codemodeActive,
    );
    runCfg.continueSessionFile = lease.sessionFile;
    const prompt = item.continueSession
      ? roles.buildSubagentPrompt(effectiveTask, agentCfg)
      : [
          "You are a subagent spawned by another session.",
          roles.buildSubagentPrompt(effectiveTask, agentCfg),
        ].join("\n\n");
    const runCwd = runCfg.cwd || cwd;

    const execution = runner
      .run({
        cwd,
        prompt,
        config: runCfg,
        runId: item.agent,
        agent: item.agent,
        promptSummary: effectiveTask,
        sessionId: childSessionId,
        agentDir: resolveTaskAgentDir(runCwd),
        signal: controller.signal,
        onProgress: (progress) => {
          manager.setProgress(taskId, progress);
          publishAsyncRunStatus(record);
        },
        onControl: (control) => {
          record.control = control;
        },
      })
      .then(async (res) => {
        const cleanup = await settleWorktree();
        manager.complete(
          taskId,
          cleanup ? `${res.output}\n\n${describeWorktreeOutcome(cleanup)}` : res.output,
          res.failed,
          controller.signal.aborted,
          res.limit,
          res.progress,
        );
        publishAsyncRunStatus(record);
      })
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const cleanup = await settleWorktree();
        manager.complete(
          taskId,
          cleanup ? `${msg}\n\n${describeWorktreeOutcome(cleanup)}` : msg,
          true,
          controller.signal.aborted,
        );
        publishAsyncRunStatus(record);
      })
      .finally(lease.release);

    record.done = execution;
    publishAsyncRunStatus(record);

    const meta = projectMetadata(record, { sessionFile: lease.sessionFile });
    return {
      content: [
        {
          type: "text",
          text: [
            continuationOf
              ? `Continuation of settled task ${continuationOf.id} (new task ID: ${taskId}, sessionID: ${childSessionId}).`
              : `Subagent started (task ID: ${taskId}, sessionID: ${childSessionId}).`,
            "status: running",
            "Its full result will arrive as a new message. Do not sleep, poll, ask it for status, or duplicate its work; continue on non-overlapping tasks, or end your turn if there is nothing else to do.",
          ].join("\n"),
        },
      ],
      details: {
        id: meta.id,
        status: meta.status,
        ...(meta.agent !== undefined && { agent: meta.agent }),
        ...(meta.description !== undefined && { description: meta.description }),
        ...(meta.sessionId !== undefined && { sessionId: meta.sessionId }),
        ...(meta.cwd !== undefined && { cwd: meta.cwd }),
        ...(meta.sessionFile !== undefined && { sessionFile: meta.sessionFile }),
        ...(record.asyncRun && {
          mode: "single",
          runId: taskId,
          asyncId: taskId,
          asyncDir: record.asyncRun.dir,
          results: [],
        }),
        ...(meta.revivedFrom !== undefined && { revivedFrom: meta.revivedFrom }),
      },
    };
  };

  const continueTask = async (
    task: SubagentTaskRecord,
    message: string,
    continueOptions: SteerOrContinueOptions,
  ): Promise<{ id: string; details: unknown }> => {
    const refusal = continuationRefusal(task);
    if (refusal) throw new Error(refusal);
    const continued = await launch({
      ...continueOptions,
      input: {
        agent: task.agent ?? FALLBACK_ROLE,
        task: message,
        description: /^Continue(?:\s|$)/i.test(task.description)
          ? task.description
          : `Continue ${task.description}`,
        cwd: task.worktree ? task.worktree.repoCwd : task.cwd,
        continueSession: task.sessionId,
      },
      continuationOf: task,
    });
    return {
      id: String((continued.details as { id?: string }).id),
      details: continued.details,
    };
  };

  const steerOrContinue = async (
    id: string,
    message: string,
    steerOptions: SteerOrContinueOptions,
  ): Promise<SteerOrContinueResult> => {
    const task = findSessionTask(
      id.trim(),
      steerOptions.parentSessionId,
      steerOptions.parentSessionFile,
    );
    if (!task) return { kind: "not_found" };
    const text = message.trim();
    if (!text) return { kind: "empty_message", task };
    if (task.status !== "running") {
      const continued = await continueTask(task, text, steerOptions);
      return {
        kind: "continued",
        task,
        continuedId: continued.id,
        details: continued.details,
      };
    }
    const disposition = await manager.steer(task.id, text);
    return {
      kind: "steered",
      task,
      disposition,
      receipt: formatSteerReceipt(task.id, disposition),
      details: {
        ...toMessageDetails(task, options.agentDir),
        steerDisposition: disposition,
      },
    };
  };

  return {
    manager,
    orphanDir: resolveOrphanDir,
    worktreeRoot: resolveWorktreeRoot,
    resolveAgentDir: resolveTaskAgentDir,
    projectMetadata,
    toMessageDetails: (task) => toMessageDetails(task, options.agentDir),
    toSummaryDetails: (task) => toSummaryDetails(task, options.agentDir),
    formatStatus: formatSubagentStatus,
    formatTaskStatus: (task, now) => formatSubagentTaskStatus(task, now, options.agentDir),
    formatExitMessage: (task) =>
      formatSubagentExitMessage(task, {
        agentDir: options.agentDir,
        getRunningBackgroundWork: (sessionId, sessionFile) =>
          getRunningWork(sessionId, sessionFile),
      }),
    formatSummaryState: (task) =>
      task.limitReason
        ? limitedTaskStatus(task)
        : task.status === "succeeded"
          ? "completed"
          : task.status,
    publishAsyncRunStatus,
    asyncRunPointer,
    asyncRunNoticeHeader,
    launch,
    continueTask,
    steerOrContinue,
    findSessionTask,
    rehydrateTask,
    listInterruptedTasks: (parentSessionId, orphanDirOverride, parentSessionFile) =>
      Array.from(
        interruptedTasks(
          parentSessionId,
          orphanDirOverride ?? resolveOrphanDir(),
          undefined,
          parentSessionFile,
        ),
      ),
    recoverOrphans: (recoverOptions) =>
      createProcessSupervisor({
        subagentDir: recoverOptions?.orphanDir ?? resolveOrphanDir(),
      }).reapSubagents({
        scanRunDirs: recoverOptions?.scanRunDirs,
        onFinalizeRunDir: finalizeInterruptedRun,
      }),
    sweepWorktrees: (sweepOptions) =>
      sweepOrphanedWorktrees(
        { worktreeRoot: resolveWorktreeRoot() },
        {
          cleanupPeriodDays: sweepOptions?.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS,
          ...(sweepOptions?.now !== undefined ? { now: sweepOptions.now } : {}),
        },
      ),
    pruneWorktrees: () => worktreeRepoTracker.prune(),
  };
}

/**
 * Production reload-safe singleton coordinator. Pins only the task `Map` to a process
 * global so tasks started before `/reload` remain visible and stoppable while methods
 * always come from the freshly loaded module code.
 */
export const defaultTaskCoordinator: SubagentTaskCoordinator = createTaskCoordinator({
  tasks: (globalStore[SUBAGENT_TASKS_KEY] ??= new Map()),
  sharedCallbacks: true,
});

export const subagentManager: SubagentTaskManager = defaultTaskCoordinator.manager;

export function reapSubagentOrphans(
  orphanDir?: string,
  options: { scanRunDirs?: boolean } = {},
): Promise<void> {
  return defaultTaskCoordinator.recoverOrphans({
    scanRunDirs: options.scanRunDirs,
    orphanDir: orphanDir ?? subagentOrphanDir(),
  });
}

export function rehydrateInterruptedTask(
  id: string,
  parentSessionId: string,
  orphanDir?: string,
): SubagentTaskRecord | undefined {
  return defaultTaskCoordinator.rehydrateTask(
    id,
    parentSessionId,
    orphanDir ?? subagentOrphanDir(),
  );
}
