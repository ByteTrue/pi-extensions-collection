import { cleanupWorktree, createWorktree, describeWorktreeOutcome, discardWorktree, pruneWorktrees, sweepOrphanedWorktrees, type WorktreeCleanupResult } from "./worktree.js";
import { readdirSync, readFileSync, realpathSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
  ROSTER_SECTION,
  buildAgentRosterText,
  buildSubagentPrompt,
  isCodemodeActive,
  parseNonNegativeInt,
  resolveAgentDir,
  resolveAgentRole,
  resolveRunConfig,
  runSubagentConfigCommand,
  splitModelThinking,
} from "./roles.js";
import {
  registerBackgroundWork,
  runningBackgroundWork,
} from "../shared/background-work.js";
import {
  attachCompletionDelivery,
  DEFAULT_COMPLETION_BATCH_CAP_CHARS,
  type CompletionFormatAdapter,
  type ManagedCompletionController,
} from "../shared/completion-delivery.js";
import {
  createProcessSupervisor,
  ensurePrivateDir,
  ORPHAN_RUN_DIR_PATTERN,
  SESSION_ID_PATTERN,
  subagentOrphanDir,
} from "../shared/process-supervision.js";
import {
  rpcRunner,
  type LimitReason,
  type ProgressDetails,
  type RunLimit,
  type RunState,
  type SteerDisposition,
  type SubagentRunControl,
  type ToolTrace,
  type Usage,
} from "./rpc-runner.js";

export type { LimitReason, ProgressDetails, RunLimit, RunState, RunStatus, SteerDisposition, SubagentRunControl, ToolStatus, ToolTrace, Usage } from "./rpc-runner.js";

const BACK = "Back";
const VIEW_STATUS = "View status & output";
const STOP_TASK = "Stop task";

export async function runSubagentCommand(
  ctx: ExtensionCommandContext,
  args = "",
): Promise<void> {
  const sessionId = ctx.sessionManager?.getSessionId?.() ?? "default";
  const trimmed = args.trim();
  if (trimmed) {
    const steerMatch = /^steer\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(trimmed);
    if (steerMatch) {
      const targetId = steerMatch[1]!;
      const message = steerMatch[2]?.trim() ?? "";
      const task =
        subagentManager.get(targetId) ??
        rehydrateInterruptedTask(targetId, sessionId) ??
        subagentManager.get(targetId);
      if (!task || task.parentSessionId !== sessionId) {
        ctx.ui?.notify?.(`No subagent task found with id "${targetId}".`, "warning");
        return;
      }
      if (!message) {
        ctx.ui?.notify?.("Usage: /subagent steer <id> <message>", "warning");
        return;
      }
      if (task.status !== "running") {
        try {
          const continued = await continueSettledTask(task, message, ctx);
          ctx.ui?.notify?.(`Task ${task.id} already settled (${task.status}); sent as a Continuation Message — new task ID: ${continued.id}.`, "info");
        } catch (error) {
          ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }
      try {
        const disposition = await subagentManager.steer(task.id, message);
        ctx.ui?.notify?.(formatSteerReceipt(task.id, disposition), disposition === "queued" ? "warning" : "info");
      } catch (error) {
        ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "warning");
      }
      return;
    }
    const stopMatch = /^(?:(?:stop|kill)\s+)?(\S+)$/i.exec(trimmed);
    const targetId = stopMatch ? stopMatch[1]! : trimmed;
    const task = subagentManager.get(targetId);
    if (!task || task.parentSessionId !== sessionId) {
      ctx.ui?.notify?.(`No subagent task found with id "${targetId}".`, "warning");
      return;
    }
    if (task.status !== "running" || !subagentManager.stop(task.id)) {
      ctx.ui?.notify?.(`[${task.id}] is already ${task.status}; nothing to stop.`, "info");
      return;
    }
    ctx.ui?.notify?.(`Stopped ${task.id} (${task.agent ?? "subagent"}).`, "info");
    return;
  }

  if (!ctx.hasUI) return;

  while (true) {
    const tasks = subagentManager.list(sessionId);
    if (tasks.length === 0) {
      ctx.ui.notify("No subagent tasks in current session. (Use /subagent-config to configure roles.)", "info");
      return;
    }

    const running = tasks.filter((t) => t.status === "running").length;
    const now = Date.now();
    const options = tasks.map((t) => {
      const elapsed = fmtDur(Math.max(0, (t.finishedAt ?? now) - t.startedAt));
      return `[${t.status}] ${t.agent ?? "subagent"}: ${oneLine(t.description, 60)} (${elapsed}) — ${t.id}`;
    });

    const selected = await ctx.ui.select(
      `Subagent tasks (${running} running, ${tasks.length} total)`,
      [...options, BACK],
    );
    if (!selected || selected === BACK) return;

    const picked = tasks[options.indexOf(selected)];
    if (!picked) continue;

    while (true) {
      const current = subagentManager.get(picked.id) ?? picked;
      const actions = [VIEW_STATUS];
      if (current.status === "running") actions.push(STOP_TASK);
      actions.push(BACK);

      const action = await ctx.ui.select(
        `[${current.id}] ${current.agent ?? "subagent"} · ${current.status} — ${oneLine(current.description, 60)}`,
        actions,
      );
      if (!action || action === BACK) break;

      if (action === VIEW_STATUS) {
        const statusText = formatSubagentTaskStatus(current);
        const body = current.output.trim()
          ? `${statusText}\n\n--- Output ---\n${current.output}`
          : statusText;
        await ctx.ui.editor(`Subagent ${current.id} (${current.agent ?? "subagent"})`, body);
        continue;
      }

      if (action === STOP_TASK) {
        const confirmed = await ctx.ui.confirm(
          "Stop this subagent task?",
          `${current.id} (${current.agent ?? "subagent"}): ${current.description}`,
        );
        if (!confirmed) continue;
        if (subagentManager.stop(current.id)) {
          ctx.ui.notify(`Stopped ${current.id} (${current.agent ?? "subagent"}).`, "info");
        }
        break;
      }
    }
  }
}

// ── Types ──────────────────────────────────────────────────────────────
export type JsonObject = Record<string, unknown>;
export type TextContent = { type: "text"; text: string };

export interface PiToolResult {
  content: TextContent[];
  details?: unknown;
}

export interface PiExtensionContext {
  cwd?: string;
  hasUI?: boolean;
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
  tools?: string[];
  cwd?: string;
  /** Internal: the settled child session a Continuation Message continues. Not a tool parameter. */
  continueSession?: string;
  id?: string;
  timeoutMs?: number;
  maxTurns?: number;
  /** Stall watchdog window in ms; 0 disables it. Default: DEFAULT_STALL_TIMEOUT_MS. */
  stallTimeoutMs?: number;
  /** `"worktree"` runs the child in an **Isolated Worktree**; `"off"` or omitted runs it in the parent's working directory. */
  isolation?: "off" | "worktree";
}

/** Normalized task: agent and description are guaranteed by normalizeTask. */
export interface SubagentTaskItem {
  task: string;
  description: string;
  agent: string;
  tools?: string[];
  cwd?: string;
  /** Internal: the settled child session a Continuation Message continues. Not a tool parameter. */
  continueSession?: string;
  id?: string;
  timeoutMs?: number;
  maxTurns?: number;
  stallTimeoutMs?: number;
  isolation?: "off" | "worktree";
}

// ── Constants ─────────────────────────────────────────────────────────
const SETTLED_HISTORY_LIMIT = 100;

// ── State types ───────────────────────────────────────────────────────
/** A run-level budget; every field is optional (ADR 0002: no defaults). */
export type SubagentBudget = { maxTurns?: number; timeoutMs?: number; stallTimeoutMs?: number };
/** Additive status.json flag per limit reason (pi-subagents vocabulary; "interrupted" is ours). */
const LIMIT_FLAG: Record<LimitReason, string> = {
  max_turns: "turnBudgetExceeded",
  timeout: "timedOut",
  stall: "stalled",
  interrupted: "interrupted",
};
/** The role a Continuation Message launches with when the settled task carries none. */
const FALLBACK_ROLE = "general";

function modelLabel(r: RunState): string | undefined {
  const { model, thinking } = splitModelThinking(r.model, r.thinking);
  if (!model) return undefined;
  return thinking && thinking !== "off" ? `${model}(${thinking})` : model;
}

/**
 * Where pi persisted the child's session: `<agentDir>/sessions/<encoded cwd>/<ts>_<sessionId>.jsonl`.
 * Mirrors pi's getDefaultSessionDirPath (not exported). The full model behaviour history lives there.
 */
// Session-dir listing cache, keyed by directory. toMessageDetails() runs on every
// subagent_status poll and once per exit record; without the cache each call is a
// synchronous readdir over a directory that grows with every session pi ever wrote.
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

export function sessionLogPath(
  run: Pick<RunState, "cwd" | "sessionId" | "agentDir">,
): string | undefined {
  if (!run.cwd) return undefined;
  const agentDir = run.agentDir ?? resolveAgentDir(run.cwd);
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
  // session id (should not happen — pi ids are unique — but the id may come from the
  // caller on resume), the newest timestamp wins rather than readdir order.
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

// ── Utilities ─────────────────────────────────────────────────────────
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

function isObj(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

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

function cloneProgress(d: ProgressDetails): ProgressDetails {
  return {
    ...d,
    run: {
      ...d.run,
      tools: d.run.tools.map((t) => ({ ...t })),
      usage: { ...d.run.usage },
    },
  };
}

function oneLine(v: unknown, max = 80): string {
  return String(v || "...")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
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

// ── Orphan reaper (SIGKILL/crash) ─────────────────────────────────────
export const SUBAGENT_ORPHAN_DIR = subagentOrphanDir();
const SHUTDOWN_WAIT_MS = 5_000;

export function reapSubagentOrphans(
  orphanDir = SUBAGENT_ORPHAN_DIR,
  options: { scanRunDirs?: boolean } = {},
): Promise<void> {
  return createProcessSupervisor({ subagentDir: orphanDir }).reapSubagents({
    scanRunDirs: options.scanRunDirs,
    onFinalizeRunDir: finalizeInterruptedRun,
  });
}

/**
 * The private sidecar of a run directory: what a later Pi process needs to rebuild the
 * in-memory task record and continue an interrupted run (ADR 0002, decision 6). The
 * host-facing status.json stays free of the parent session id.
 */
type ContinuationRecord = Pick<
  SubagentTaskRecord,
  "parentSessionId" | "sessionId" | "cwd" | "description" | "agent" | "budget" | "tools" | "startedAt" | "worktree" | "transcriptCwd"
> & { taskId: string; agentDir?: string };

function continuationRecordPath(runDir: string): string {
  return join(runDir, "continuation.json");
}

function writeContinuationRecord(runDir: string, task: SubagentTaskRecord): void {
  const record: ContinuationRecord = {
    taskId: task.id,
    agentDir: resolveAgentDir(),
    parentSessionId: task.parentSessionId,
    sessionId: task.sessionId,
    cwd: task.cwd,
    description: task.description,
    agent: task.agent,
    budget: task.budget,
    tools: task.tools,
    startedAt: task.startedAt,
    worktree: task.worktree,
    transcriptCwd: task.transcriptCwd,
  };
  writeJsonAtomic(continuationRecordPath(runDir), record);
}

/** Startup delivery and explicit continuation use the same ownership and session checks. */
function* interruptedTasks(parentSessionId: string, orphanDir: string, taskId?: string): Generator<SubagentTaskRecord> {
  let entries: string[];
  try {
    entries = readdirSync(orphanDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!ORPHAN_RUN_DIR_PATTERN.test(name)) continue;
    const runDir = join(orphanDir, name);
    const sidecar = readJsonFile(continuationRecordPath(runDir)) as Partial<ContinuationRecord> | undefined;
    if (!sidecar || sidecar.parentSessionId !== parentSessionId) continue;
    if (sidecar.agentDir && sidecar.agentDir !== resolveAgentDir()) continue;
    const id = sidecar.taskId;
    if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id) || (taskId !== undefined && id !== taskId)) continue;
    if (typeof sidecar.sessionId !== "string" || !sidecar.sessionId.startsWith("sub_") || !SESSION_ID_PATTERN.test(sidecar.sessionId)) continue;
    const status = readJsonFile(join(runDir, "status.json"));
    if (status?.state !== "failed" || status.limitReason !== "interrupted") continue;
    const record: SubagentTaskRecord = {
      id,
      parentSessionId,
      sessionId: sidecar.sessionId,
      cwd: typeof sidecar.cwd === "string" ? sidecar.cwd : undefined,
      description: typeof sidecar.description === "string" ? sidecar.description : "Interrupted task",
      agent: typeof sidecar.agent === "string" ? sidecar.agent : undefined,
      status: "failed",
      output: "",
      startedAt: typeof sidecar.startedAt === "number" ? sidecar.startedAt : Date.now(),
      finishedAt: typeof status.endedAt === "number" ? status.endedAt : undefined,
      controller: new AbortController(),
      notifyOnExit: true,
      notificationPending: false,
      done: Promise.resolve(),
      limitReason: "interrupted",
      partial: true,
      budget: sidecar.budget,
      tools: Array.isArray(sidecar.tools) ? sidecar.tools.filter((t): t is string => typeof t === "string") : undefined,
      // An interrupted isolated run never settled its worktree, so its continuation is refused.
      worktree:
        isObj(sidecar.worktree) && typeof sidecar.worktree.repoCwd === "string" && typeof sidecar.worktree.worktreePath === "string"
          ? { settled: false, repoCwd: sidecar.worktree.repoCwd, worktreePath: sidecar.worktree.worktreePath }
          : undefined,
      transcriptCwd: typeof sidecar.transcriptCwd === "string" ? sidecar.transcriptCwd : undefined,
      asyncRun: { dir: runDir, settled: true },
    };
    record.output = limitNotice(record, "interrupted when the parent process exited");
    yield record;
  }
}

export function rehydrateInterruptedTask(
  id: string,
  parentSessionId: string,
  orphanDir = SUBAGENT_ORPHAN_DIR,
): SubagentTaskRecord | undefined {
  for (const record of interruptedTasks(parentSessionId, orphanDir, id)) {
    subagentManager.register(record);
    return record;
  }
  return undefined;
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
  writeJsonAtomic(statusPath, { ...status, state: "failed", partial: true, limitReason: "interrupted", endedAt: Date.now() });
}

function formatSteerReceipt(taskId: string, disposition: SteerDisposition): string {
  if (disposition === "delivered") return `Delivered steering to ${taskId}.`;
  if (disposition === "handled") return `Steering handled by ${taskId}.`;
  return `Steering queued for ${taskId}; delivery was not observed within 3 seconds. The model may not have consumed it yet.`;
}

/** Persist parent ownership and serialize every writer of a child transcript. */
export function acquireSubagentSession(
  cwd: string,
  agentDir: string,
  sessionId: string,
  parentSessionId: string,
  resume: boolean,
  /** The child's original cwd when the continuation runs somewhere else; ownership and the transcript stay there. */
  resumeFromCwd?: string,
): { release: () => void; sessionFile?: string } {
  assertSessionIdShape(sessionId, resume ? "continueSession" : "id");
  const dir = join(agentDir, "subagent-sessions");
  if (!ensurePrivateDir(dir)) throw new Error("Cannot create private subagent session state: " + dir);
  const ownerPath = join(dir, sessionId + ".json");
  const lockPath = join(dir, sessionId + ".lock");
  const token = JSON.stringify({ pid: process.pid, token: randomBytes(16).toString("hex") });
  try {
    writeFileSync(lockPath, token, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error("Subagent session is in use or has a crash lock. After confirming its parent and child have exited, remove: " + lockPath);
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
    if (!resume) {
      writeFileSync(ownerPath, JSON.stringify({ parentSessionId, cwd: resolve(cwd) }), { flag: "wx", mode: 0o600 });
      return { release };
    }
    let owner: unknown;
    try {
      owner = JSON.parse(readFileSync(ownerPath, "utf8"));
    } catch {
      throw new Error("Cannot verify ownership of this child session. Older untracked sessions must be read as history; start a new child.");
    }
    if (!isObj(owner) || owner.parentSessionId !== parentSessionId) {
      throw new Error("Cannot resume a child belonging to another parent session.");
    }
    // A continuation of an isolated task deliberately runs in another directory
    // (ADR 0005); the session still belongs to the cwd the child was created in.
    const originalCwd = resumeFromCwd ?? cwd;
    if (owner.cwd !== resolve(originalCwd)) throw new Error("Resume must use the child's original cwd: " + String(owner.cwd));
    const sessionFile = sessionLogPath({ cwd: originalCwd, sessionId, agentDir });
    if (!sessionFile) throw new Error("The owned child session has no transcript to resume.");
    return { release, sessionFile };
  } catch (error) {
    release();
    throw error;
  }
}

// ── Normalization Helper ──────────────────────────────────────────────
// Session ids reach the child's argv (--session/--session-id), so anything
// beyond letters/digits/-/_ would be argv injection or a silently broken
// continuation. Agents get a sanitizer; continueSession/id get this gate.
function assertSessionIdShape(value: string, field: "continueSession" | "id"): void {
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new Error(
      field === "continueSession"
        ? 'Invalid "continueSession": expected a session id or partial UUID (letters, digits, - or _; max 128 chars).'
        : 'Invalid "id": expected letters, digits, - or _ (max 128 chars).',
    );
  }
}

/** One call = one task (issue 095). Known fields only; model/thinking never pass through. */
/** The tool's parameters, in schema order. */
const TOOL_PARAMETERS = [
  "task",
  "agent",
  "description",
  "tools",
  "cwd",
  "timeoutMs",
  "maxTurns",
  "stallTimeoutMs",
  "isolation",
];
/** Fields internal callers set; the tool schema never advertises them. */
const KNOWN_INPUT_FIELDS = new Set([...TOOL_PARAMETERS, "continueSession", "id"]);

export function normalizeTask(input: SubagentInput): SubagentTaskItem {
  const task = String(input.task || "").trim();
  if (!task)
    throw new Error(
      "No task specified. Provide 'task' with the prompt to execute.",
    );
  const agent = (str(input.agent) ?? "").trim();
  if (!agent)
    throw new Error(
      "'agent' is required: pass the name of a role from the roster in the system prompt.",
    );
  const description = (str(input.description) ?? "").trim();
  if (!description)
    throw new Error(
      "'description' is required: pass a short 3-5 word label for the task.",
    );
  // A parameter this tool does not have fails loudly. Dropping it silently is
  // what let a hallucinated `worktree: true` pass for isolation (ADR 0005).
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
  const continueSession = input.continueSession !== undefined ? (str(input.continueSession) ?? "") : "";
  if (continueSession) {
    assertSessionIdShape(continueSession, "continueSession");
    // The entry also verifies parent ownership and holds a cross-process lock.
    if (!continueSession.startsWith("sub_"))
      throw new Error(
        'Invalid "continueSession": only subagent sessions (id starting with "sub_") can be continued.',
      );
  }
  const id = input.id !== undefined ? (str(input.id) ?? "") : "";
  if (id) assertSessionIdShape(id, "id");
  // Both name the child session; with different values the resolved session would
  // depend on an invisible precedence rule, so make the caller pick one.
  if (continueSession && id) {
    throw new Error("Pass either 'continueSession' or 'id', not both.");
  }
  return {
    task,
    description: oneLine(description, 80),
    agent,
    tools: input.tools,
    cwd: input.cwd,
    continueSession: continueSession || undefined,
    id: id || undefined,
    timeoutMs:
      typeof input.timeoutMs === "number" && input.timeoutMs > 0
        ? input.timeoutMs
        : undefined,
    maxTurns:
      typeof input.maxTurns === "number" && input.maxTurns > 0
        ? input.maxTurns
        : undefined,
    stallTimeoutMs: parseNonNegativeInt(input.stallTimeoutMs),
    isolation,
  };
}

/** Plain-text one-liner for the record description, status bar and exit messages (no ANSI). */
export function describeTask(item: SubagentTaskItem): string {
  return item.description || oneLine(item.task, 60);
}

// ── Task Manager ──────────────────────────────────────────────────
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
  /** The call-level budgets; a Continuation Message applies them to the new run. */
  budget?: SubagentBudget;
  /** The call-level tool restriction (undefined = the role's tools); kept by a Continuation Message. */
  tools?: string[];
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

function asyncRunOutcome(task: SubagentTaskRecord): "completed" | "failed" | "stopped" {
  return task.status === "succeeded" ? "completed" : task.status === "failed" ? "failed" : "stopped";
}

function asyncRunSessionFile(task: SubagentTaskRecord): string | undefined {
  const run = task.progress?.run;
  return run ? sessionLogPath(run) : task.sessionId ? sessionLogPath({ sessionId: task.sessionId, cwd: task.cwd }) : undefined;
}

function publishAsyncRunStatus(task: SubagentTaskRecord, attempt = 0): boolean {
  if (!task.asyncRun || task.limitReason === "interrupted") return false;
  const outcome = asyncRunOutcome(task);
  const state = !task.asyncRun.settled ? "running" : outcome === "completed" ? "complete" : outcome;
  const sessionFile = asyncRunSessionFile(task);
  // Additive only: hosts pin the state word and the pointer lines; the limit flags tell a host
  // (pi-subagents and other RPC hosts) that the failure is resumable. `pid` is the extension host
  // process, so a later start can tell an orphaned run from a live one.
  const limitFlags: Record<string, unknown> = {};
  if (task.limitReason) {
    limitFlags.partial = true;
    limitFlags.limitReason = task.limitReason;
    limitFlags[LIMIT_FLAG[task.limitReason]] = true;
  }
  const status: JsonObject = {
    state,
    steps: [{ agent: task.agent ?? "subagent", sessionFile }],
    pid: process.pid,
    ...limitFlags,
    ...(task.revivedFrom && { revivedFrom: task.revivedFrom }),
  };
  const snapshot = JSON.stringify(status);
  if (snapshot === task.asyncRun.snapshot) return Boolean(sessionFile);
  try {
    writeJsonAtomic(join(task.asyncRun.dir, "status.json"), status);
    task.asyncRun.snapshot = snapshot;
    return Boolean(sessionFile);
  } catch (error) {
    // Progress gets another write on change. A terminal snapshot has no next
    // change, so a transient Windows sharing violation can strand readers.
    if (task.asyncRun.settled) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt < 5 && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
        setTimeout(() => publishAsyncRunStatus(task, attempt + 1), 50 * 2 ** attempt);
      } else {
        console.warn(`Could not publish final status for ${task.id}:`, error);
      }
    }
    return false;
  }
}

function asyncRunPointer(task: SubagentTaskRecord): string {
  if (!task.asyncRun) return "";
  const file = asyncRunSessionFile(task);
  return ["Retention-managed async directory: " + task.asyncRun.dir, ...(file && !/[\r\n]/.test(file) && file.length < DEFAULT_COMPLETION_BATCH_CAP_CHARS / 2 ? ["Session file: " + file] : [])].join("\n") + "\n";
}

function asyncRunNoticeHeader(task: SubagentTaskRecord, count: number): string {
  return count > 1 ? "Background tasks completed (" + count + "):" : "Background task " + asyncRunOutcome(task) + ": **" + task.id + "**";
}

/**
 * Pure-data snapshot of a finished task for sendMessage details. Pi core runs
 * structuredClone over session messages before every LLM call, and live objects
 * like Promise / AbortController make that throw — so anything handed to
 * sendMessage must be clone-safe (strings, numbers, booleans only).
 */
export function toMessageDetails(
  task: SubagentTaskRecord,
): Record<string, unknown> {
  const {
    controller: _controller,
    control: _control,
    done: _done,
    notifyOnExit: _notifyOnExit,
    notificationPending: _notificationPending,
    progress: _progress,
    asyncRun: _asyncRun,
    ...safe
  } = task;
  // Hoist the child session pointer to clone-safe top-level fields so transcript
  // replay can locate the child session log directly from the session entry.
  // progress itself stays stripped (ff 073); sessionFile resolves via a
  // directory read that returns undefined until pi has written the log — absent
  // keys mean "not known", never an error.
  const run = task.progress?.run;
  if (!run) return safe;
  const sessionFile = sessionLogPath(run);
  return {
    ...safe,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
    ...(run.cwd ? { cwd: run.cwd } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  };
}

export function toSummaryDetails(
  task: Pick<SubagentTaskRecord, "id" | "status" | "progress"> & {
    agent?: string;
    description?: string;
    revivedFrom?: string;
    sessionId?: string;
    cwd?: string;
  },
): {
  id: string;
  status: SubagentTaskRecord["status"];
  agent?: string;
  description?: string;
  revivedFrom?: string;
  sessionId?: string;
  cwd?: string;
  sessionFile?: string;
} {
  const run = task.progress?.run;
  const sessionId = run?.sessionId || task.sessionId;
  const cwd = run?.cwd || task.cwd;
  const sessionFile = sessionId && cwd ? sessionLogPath({ sessionId, cwd, agentDir: run?.agentDir }) : undefined;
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

/**
 * Footer text: `sub:N · <agent> <elapsed> · …` per running task, oldest first.
 * Caps at 3 entries (`+N more`) to keep the footer short; per-task detail lives
 * in /subagent and subagent_status (issue 095: records are now 1:1 with children,
 * so each deserves a slot).
 */
export function formatSubagentStatus(
  tasks: SubagentTaskRecord[],
  now = Date.now(),
): string | undefined {
  const running = tasks.filter((t) => t.status === "running");
  if (running.length === 0) return undefined;
  const sorted = [...running].sort((a, b) => a.startedAt - b.startedAt);
  const parts = sorted
    .slice(0, 3)
    .map(
      (t) =>
        `${t.agent ?? "subagent"} ${fmtDur(Math.max(0, now - t.startedAt))}`,
    );
  const rest = running.length - parts.length;
  if (rest > 0) parts.push(`+${rest} more`);
  return `sub:${running.length} · ${parts.join(" · ")}`;
}

/**
 * Compact plain-text status for the subagent_status tool: header + activity +
 * recent tool calls + child session log path. The task's output is NOT included —
 * it is delivered by the exit notification (issue 095).
 */
export function formatSubagentTaskStatus(
  task: SubagentTaskRecord,
  now = Date.now(),
): string {
  const elapsed = fmtDur(
    Math.max(0, (task.finishedAt ?? now) - task.startedAt),
  );
  const status = task.limitReason ? limitedTaskStatus(task) : task.status;
  const lines = [
    `[${task.id}] ${task.agent ?? "subagent"} · ${status} · ${elapsed}`,
    `Task: ${task.description}`,
  ];
  const run = task.progress?.run;
  if (!run) return lines.join("\n") + "\n(no progress yet)";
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
      const icon =
        t.status === "running" ? "▸" : t.status === "failed" ? "✗" : "✓";
      lines.push(`  ${icon} ${toolBrief(t)}`);
    }
  }
  const log = sessionLogPath(run);
  if (log) lines.push(`⎘ session log: ${log}`);
  return lines.join("\n");
}

interface ManagerCallbacks {
  onExit?: (task: SubagentTaskRecord) => void;
  onChange?: (task?: SubagentTaskRecord) => void;
}

const CALLBACKS_KEY = Symbol.for("@bytetrue/pi-subagent.callbacks");
const callbacksGlobal = globalThis as unknown as Record<
  symbol,
  ManagerCallbacks | undefined
>;
const sharedCallbacks: ManagerCallbacks = (callbacksGlobal[CALLBACKS_KEY] ??= {});

export class SubagentTaskManager {
  constructor(
    private readonly tasks: Map<string, SubagentTaskRecord> = new Map(),
    // The extension singleton shares callbacks through a process global so a
    // task started before /reload notifies the current pi, not the invalidated
    // old extension runtime. Test managers keep instance-local callbacks.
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
      throw new Error(`Subagent task "${id}" is not running; send a Continuation Message with subagent_steer instead.`);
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
    if (task) {
      task.notificationPending = false;
    }
    this.pruneSettledHistory();
  }

  private pruneSettledHistory(): void {
    const removable = Array.from(this.tasks.values())
      .filter((task) => task.status !== "running" && (!task.notifyOnExit || task.notificationPending === false))
      .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    for (const task of removable.slice(0, -SETTLED_HISTORY_LIMIT)) this.tasks.delete(task.id);
  }

  list(parentSessionId?: string): SubagentTaskRecord[] {
    return Array.from(this.tasks.values())
      .filter((t) => !parentSessionId || t.parentSessionId === parentSessionId)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  getRunningCount(parentSessionId?: string): number {
    return Array.from(this.tasks.values()).filter(
      (t) =>
        (!parentSessionId || t.parentSessionId === parentSessionId) &&
        t.status === "running",
    ).length;
  }

  async clearSession(parentSessionId: string, onDrained?: () => void): Promise<void> {
    const sessionTasks = Array.from(this.tasks.values()).filter(
      (t) => t.parentSessionId === parentSessionId,
    );
    for (const t of sessionTasks) {
      if (!onDrained) t.notifyOnExit = false;
      if (t.status === "running") this.stop(t.id);
      if (!onDrained) this.tasks.delete(t.id);
    }
    // Do not hang Pi on a child that refuses to die; its journal stays for the
    // next-start reaper.
    await Promise.all(
      sessionTasks.map((t) => new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
        timer.unref?.();
        void (t.done ?? Promise.resolve()).catch(() => {}).then(() => {
          clearTimeout(timer);
          resolve();
        });
      })),
    );
    onDrained?.();
    for (const t of sessionTasks) {
      // Keep undrained children and failed sends available for completion/retry.
      if (!onDrained || !t.notifyOnExit || t.notificationPending === false) this.tasks.delete(t.id);
    }
    this.emitChange();
  }

  private emitChange(task?: SubagentTaskRecord): void {
    try {
      this.changeHandler?.(task);
    } catch {}
  }
}

// /reload re-evaluates this module. Pin the task *data* (a Map) to a process global so tasks
// started before a reload stay visible and stoppable, but build the manager itself fresh each
// load so its methods always come from the current code. Pinning the instance instead left an
// old prototype alive after an upgrade-reload ("setProgress is not a function", issue 088).
const SUBAGENT_TASKS_KEY = Symbol.for("@bytetrue/pi-subagent.tasks");
const globalStore = globalThis as unknown as Record<
  symbol,
  Map<string, SubagentTaskRecord> | undefined
>;
/**
 * Starts a new Async Run of a settled task's child session (a Continuation Message, ADR 0002).
 * Installed by the extension factory, which owns the launch path; `/subagent steer` lives at
 * module level and reaches the launch path only through this hook.
 */
export let continueSettledTask: (
  task: SubagentTaskRecord,
  message: string,
  ctx?: PiExtensionContext,
) => Promise<{ id: string; details: unknown }> = () => {
  throw new Error("Subagent continuation is unavailable: the subagent extension is not loaded.");
};

export const subagentManager: SubagentTaskManager = new SubagentTaskManager(
  (globalStore[SUBAGENT_TASKS_KEY] ??= new Map()),
  true,
);

registerBackgroundWork("subagent", (sessionId) =>
  subagentManager
    .list(sessionId)
    .filter((task) => task.status === "running")
    .map((task) => ({
      kind: "subagent",
      id: task.sessionId ?? task.progress?.run.sessionId ?? task.id,
      label: task.agent ? `${task.agent}: ${task.description}` : task.description,
    })),
);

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

// ── Orchestrator ──────────────────────────────────────────────────────
function limitedTaskStatus(task: SubagentTaskRecord): string {
  return `failed (${task.limitReason}) — partial output available; ${continuationRefusal(task) ?? "continue with subagent_steer"}`;
}

function limitNotice(task: SubagentTaskRecord, reason: string): string {
  const advice = continuationRefusal(task) ??
    `To continue from where it left off, call: subagent_steer({ id: ${JSON.stringify(task.id)}, message: "Continue remaining work" })`;
  return `⚠️ [Subagent task ${task.id} failed: ${reason} — partial output available]\n💡 ${advice}`;
}

// ── Extension Entry Point ─────────────────────────────────────────────
export default function subagentExtension(pi: {
  registerTool?: (tool: JsonObject) => void;
  registerCommand?: (
    name: string,
    opts: {
      description?: string;
      handler: (args: string, ctx: ExtensionCommandContext) => unknown;
    },
  ) => void;
  registerShortcut?: (
    key: string,
    opts: {
      description?: string;
      handler: (ctx: PiExtensionContext) => unknown;
    },
  ) => void;
  registerMessageRenderer?: ExtensionAPI["registerMessageRenderer"];
  sendMessage?: (
    message: {
      customType?: string;
      content: string;
      display?: boolean;
      details?: unknown;
    },
    opts?: { deliverAs?: "followUp" | "steer"; triggerTurn?: boolean },
  ) => void;
  on?: (
    event: string,
    handler: (event: unknown, ctx?: PiExtensionContext) => unknown,
  ) => void;
  getThinkingLevel?: () => string;
}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const renderExit: MessageRenderer = (message, { expanded, outputPad, keyText }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const label = theme.bold(theme.fg("customMessageLabel", `[${message.customType}]`));
    const rawDetails = message.details as Record<string, unknown> | Record<string, unknown>[] | undefined;
    const details = Array.isArray(rawDetails) ? undefined : rawDetails;
    const id = typeof details?.id === "string" ? details.id : undefined;
    const rawStatus = typeof details?.status === "string" ? details.status : undefined;
    const state = rawStatus === "succeeded" ? "completed" : rawStatus;
    const description = typeof details?.description === "string" ? details.description : undefined;
    const fallback = content.split("\n").find((line) => line.trim() && !line.trimStart().startsWith("<")) ?? "(no output)";
    const summary = oneLine(id ? `${id}${state ? ` ${state}` : ""}${description ? ` — ${description}` : ""}` : fallback, 120);
    const text = expanded
      ? `${label}\n${content}`
      : `${label} ${summary} ${theme.fg("dim", `(${keyText("app.tools.expand")} to expand)`)}`;
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  };
  pi.registerMessageRenderer?.("subagent-notify", renderExit);

  let activeUi: PiExtensionContext["ui"] | undefined;
  let statusTicker: ReturnType<typeof setInterval> | undefined;

  const updateStatus = () => {
    const sid = completions.sessionId();
    if (!sid) return;
    const text = formatSubagentStatus(subagentManager.list(sid));
    activeUi?.setStatus?.("subagent", text);
    if (text && !statusTicker) {
      statusTicker = setInterval(() => updateStatus(), 1000);
      statusTicker.unref?.();
    } else if (!text && statusTicker) {
      clearInterval(statusTicker);
      statusTicker = undefined;
    }
  };

  const syncContext = (ctx?: PiExtensionContext) => {
    if (ctx?.ui) activeUi = ctx.ui;
    const sid = ctx?.sessionManager?.getSessionId?.();
    if (sid) completions.setSessionId(sid);
  };
  let activeParentModel: string | undefined = undefined;
  let activeParentThinking: string | undefined = undefined;

  const trackSessionModel = (modelObj?: { provider?: string; id?: string }) => {
    if (modelObj?.provider && modelObj?.id) {
      activeParentModel = `${modelObj.provider}/${modelObj.id}`;
    }
  };

  const resolveInheritedModel = (
    ctx?: PiExtensionContext,
  ): string | undefined => {
    // 1. Context model from tool execution
    if (ctx?.model?.provider && ctx?.model?.id) {
      activeParentModel = `${ctx.model.provider}/${ctx.model.id}`;
      return activeParentModel;
    }
    // 2. Tracked active parent model
    if (activeParentModel) {
      return activeParentModel;
    }
    // 3. Environment variables (PI_PROVIDER & PI_MODEL)
    const envProvider = process.env.PI_PROVIDER?.trim();
    const envModel = process.env.PI_MODEL?.trim();
    if (envProvider && envModel) {
      return `${envProvider}/${envModel}`;
    }
    if (envModel && envModel.includes("/")) {
      return envModel;
    }
    // 4. No inherited model: leave unset so the child pi process uses its own default
    return undefined;
  };

  const resolveInheritedThinking = (): string | undefined => {
    return (
      pi.getThinkingLevel?.() ??
      activeParentThinking ??
      process.env.PI_REASONING_LEVEL?.trim() ??
      undefined
    );
  };

  // A grouped notice keeps the host's "completed" wording (the group has settled); runs that
  // stopped at a budget limit are counted as failed in the header and spelled out per task below.
  const batchHeader = (batch: readonly BackgroundSubagentTask[], suffix: string): string => {
    const failed = batch.filter((task) => task.status === "failed").length;
    return `${batch.length} background subagent tasks completed${failed > 0 ? `, ${failed} failed` : ""}${suffix}:`;
  };
  const subagentCompletionFormat: CompletionFormatAdapter<BackgroundSubagentTask> = {
    customType: "subagent-notify",
    fullSeparator: "\n\n---\n\n",
    fullHeader: (batch) => batchHeader(batch, "") + "\n\n",
    formatFull: (task) => asyncRunPointer(task) + formatSubagentExitMessage(task),
    fullLimit: (_batch, cap) => cap - 100,
    summaryHeader: (batch) => batchHeader(batch, " (full results omitted)"),
    summaryLimit: (batch, cap) => cap - (batch[0]?.asyncRun ? 100 : 0),
    formatSummaryLine: (task, maxLineChars) => {
      const state = task.limitReason ? limitedTaskStatus(task) : task.status === "succeeded" ? "completed" : task.status;
      const details = toSummaryDetails(task);
      const sessionFile = typeof details.sessionFile === "string" ? details.sessionFile : undefined;
      const sessionId = typeof details.sessionId === "string" ? details.sessionId : undefined;
      const cwd = typeof details.cwd === "string" ? details.cwd : undefined;
      const location = sessionFile ?? (sessionId && cwd ? `${sessionId} (cwd: ${cwd})` : sessionId ?? cwd ?? "unavailable");
      const pointer = asyncRunPointer(task);
      return pointer + oneLine(`- ${task.id} — ${state}; session log: ${location}`, Math.max(0, maxLineChars - pointer.length));
    },
    wrapContent: (content, tasks) => {
      const first = tasks[0];
      return (first?.asyncRun ? asyncRunNoticeHeader(first, tasks.length) + "\n" : "") + content;
    },
    details: toMessageDetails,
    summaryDetails: toSummaryDetails,
  };

  // Only the owning session hands off an interrupted run. Once persisted, retries belong
  // to completion delivery, even if the next process opens a different session first.
  const reportInterruptions = (sessionId: string) => {
    for (const task of interruptedTasks(sessionId, SUBAGENT_ORPHAN_DIR)) {
      completions.persistTask(sessionId, task, {
        retainReceipt: true,
        useSummaryDetails: false,
        onError: (error: unknown) => console.warn(`Could not persist interrupted task ${task.id}: ${error}`),
      });
    }
  };

  let recoveredOrphans = false;
  const completions: ManagedCompletionController<BackgroundSubagentTask> = attachCompletionDelivery<BackgroundSubagentTask>({
    id: "subagent",
    storageDir: join(resolveAgentDir(), "completion-notices"),
    pendingKey: { key: Symbol.for("@bytetrue/pi-subagent.pending-exits"), format: "tasks" },
    format: subagentCompletionFormat,
    pi,
    onDelivered: (task) => subagentManager.notificationDelivered?.(task.id),
    pendingOnSessionStart: (sessionId) => subagentManager.list(sessionId).filter((task) => task.notificationPending),
    // shortcut: legacy records lack delivery state, so first upgrade may replay an old notice; exactly-once needs a host handoff API.
    adoptLegacy: () =>
      subagentManager.list().filter((task) => task.status !== "running" && task.notifyOnExit && task.notificationPending === undefined),
    onPersistError: (task, error) => console.warn(`Could not persist subagent completion ${task.id}: ${error}`),
    onFlushError: (error) => console.warn("Could not deliver subagent completions:", error),
    hooks: {
      resolveSessionId: (ctx, reason) =>
        ctx?.sessionManager?.getSessionId?.() ?? completions.sessionId() ?? (reason === "switch" ? null : "default"),
      onSessionStart: async (_event, ctx) => {
        trackSessionModel(ctx?.model);
        syncContext(ctx);
        updateStatus();
        // Retry journal kills on every session start: a previous pass may have skipped an owner
        // that was still alive at the time, or failed to confirm a kill and kept the journal. Run
        // directory / worktree sweeps stay once per process because they cost O(retained runs).
        await reapSubagentOrphans(SUBAGENT_ORPHAN_DIR, { scanRunDirs: !recoveredOrphans });
        if (!recoveredOrphans) {
          recoveredOrphans = true;
          // /reload and a crash both empty the in-memory repo set, so the shutdown prune never ran for
          // whatever was left. These are reported, never removed: ADR 0005 keeps them for inspection.
          const leftovers = await sweepOrphanedWorktrees();
          if (leftovers.length) {
            const paths = leftovers.map((item) => item.path).join("\n  ");
            console.warn(`Found ${leftovers.length} isolated worktree director${leftovers.length === 1 ? "y" : "ies"}. Check for unsaved work before deleting (daily reminder):\n  ${paths}`);
          }
        }
        const sessionId = completions.sessionId();
        if (sessionId) reportInterruptions(sessionId);
      },
      onSessionSwitch: (_event, ctx) => {
        syncContext(ctx);
        updateStatus();
        const sessionId = completions.sessionId();
        if (sessionId) reportInterruptions(sessionId);
      },
      onSessionShutdown: async (_event, ctx, info) => {
        // Entries of worktrees whose directory is gone are stale; a worktree still on disk is untouched.
        for (const repo of worktreeRepos) await pruneWorktrees(repo);
        if (statusTicker) {
          clearInterval(statusTicker);
          statusTicker = undefined;
        }
        // /reload keeps tasks alive (global Map) and re-runs session_start, but the
        // old closure's teardown still applies: pending exit notifications must
        // flush here and the status ticker must stop, or every reload drops the
        // completed-task notifications and leaves a second ticker running
        // (audit BYTE-4 #17).
        if (info?.isReload) {
          activeUi = undefined;
          return;
        }
        (ctx?.ui ?? activeUi)?.setStatus?.("subagent", undefined);
        activeUi = undefined;
        await subagentManager.clearSession(info?.sessionId ?? "default", () => info?.flush(false));
      },
    },
  });

  subagentManager.init(
    (task) => {
      completions.enqueue(task);
    },
    (task) => {
      updateStatus();
      if (task) {
        publishAsyncRunStatus(task);
      }
    },
  );

  pi.registerCommand?.("subagent", {
    description: "Browse subagent tasks, steer one with /subagent steer <id> <message>, or stop one with /subagent stop <id>",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      syncContext(ctx as unknown as PiExtensionContext);
      await runSubagentCommand(ctx, args);
      updateStatus();
    },
  });

  pi.registerCommand?.("subagent-config", {
    description: "Configure built-in roles (explore, general) or create custom subagent role Markdown files",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      syncContext(ctx as unknown as PiExtensionContext);
      await runSubagentConfigCommand(
        pi as unknown as Pick<ExtensionAPI, "sendUserMessage">,
        args,
        ctx as unknown as PiExtensionContext,
      );
    },
  });

  // Registration has no trusted session context; the roster reaches every run as a
  // system-prompt section from before_agent_start, which does have one.

  pi.registerTool?.({
    name: "subagent",
    label: "Subagent",
    description: `Delegate ONE self-contained task to an isolated child agent session. 'agent' is required: pass the name of a role from the roster in the system prompt, matching its trigger description to the job; roles come from .pi/agents/ (project, trusted projects only) and ~/.pi/agent/agents/ (global). 'description' is a short 3-5 word label shown to the user.\n\nThe call returns at once with a task id and child sessionID; the result arrives later as a new message that starts your next turn, and a report over about 40,000 characters arrives as a path to read — until then, continue with other work or end your turn. Do not sleep, poll, or ask the child for status, and work on tasks that do not overlap with the child's files. Children share your working directory unless 'cwd' or 'isolation' says otherwise: when several children will write to one repository, pass isolation: "worktree" so each works in its own git worktree. To run several tasks at once, make multiple subagent calls in the same message; use subagent_status to check one, subagent_steer to add mid-run guidance or to continue a task that stopped at a budget limit (a Continuation Message: a new run of the same child session with a fresh budget), and subagent_stop to stop one.`,
    promptSnippet:
      "Delegate a self-contained job to a roster role in an isolated child session; the call returns at once and the result arrives later as a new message.",
    // Positive-first wording (decision 001): state the wait model instead of only forbidding polling.
    promptGuidelines: [
      "Use subagent when the job is self-contained and large enough to repay the child reading its own context; keep short or interleaved work in this session",
      "Pass 'agent' with a roster role whose trigger description matches the job — e.g. 'explore' for a read-only codebase search; there is no anonymous child",
      "Pass 'description' as a short 3-5 word label: it titles the child session and the completion notice",
      "After a subagent starts, continue with non-overlapping work or end your turn; its output arrives as a new message that starts your next turn",
    ],
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "The task prompt to execute (REQUIRED).",
        },
        agent: {
          type: "string",
          description:
            "Required agent role. Pass the name of a role from the roster in the system prompt — a built-in role ('general' for multi-step work, 'explore' for read-only search), or a role document under .pi/agents/ (trusted project) or ~/.pi/agent/agents/ (global). A name that matches no document is rejected with the list of available roles.",
        },
        description: {
          type: "string",
          description:
            "Required short 3-5 word label for the task, displayed to the user and used as the child session title.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional active tool selection. Omit to use role/default tools; [] disables tools. Codemode may reach registered codemode/deferred tools outside this selection, so this is not a security sandbox.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory, resolved relative to the parent session workspace.",
        },
        isolation: {
          type: "string",
          enum: ["off", "worktree"],
          description:
            'Optional isolated worktree. "worktree" runs the child in a temporary git worktree created from the parent session\'s HEAD, so parallel writers do not share a checkout; the worktree is removed when the task settles, and any work is preserved on a branch named in the result. "off", or omitting it, runs the child in the parent\'s working directory.',
        },

        timeoutMs: {
          type: "number",
          description:
            "Optional wall-clock budget in milliseconds. No default: without it a child runs until it settles or stops making progress. A role document's own timeoutMs applies to that role, and this parameter applies to one Async Run. 0 and negative values are ignored.",
        },
        maxTurns: {
          type: "number",
          description:
            "Optional turn budget. No default: without it a child runs until it settles. Hitting it is a resumable failure (partial output kept; continue with subagent_steer). A role document's own maxTurns applies to that role, and this parameter applies to one Async Run. 0 and negative values are ignored.",
        },
        stallTimeoutMs: {
          type: "number",
          description:
            "Optional stall watchdog window in milliseconds. Default: 600000 (10m): a child that emits nothing for that long is treated as stalled (a resumable failure; continue with subagent_steer). Streaming deltas and tool events count as progress, and the window is paused while a tool executes. 0 disables the watchdog; negative values are ignored. A role document's own stallTimeoutMs applies to that role.",
        },
      },
      required: ["task", "agent", "description"],
      // Unknown parameters are refused at the boundary too, not only in normalizeTask.
      additionalProperties: false,
    },
    execute: executeSubagent,
  });

  // Launches one Async Run of a child session: a fresh task, or (continuationOf set) a new run
  // of a settled task's child session, started by a Continuation Message. The result is
  // launch-shaped in both cases; a continuation adds `revivedFrom`.
  /** Repositories this extension created an **Isolated Worktree** in; their stale entries are pruned at shutdown. */
  const worktreeRepos = new Set<string>();

  async function executeSubagent(
    _id: string,
    input: SubagentInput,
    _signal?: AbortSignal,
    _onUpdate?: (r: PiToolResult) => void,
    ctx?: PiExtensionContext,
    continuationOf?: SubagentTaskRecord,
  ): Promise<PiToolResult> {
      const cwd = ctx?.cwd ?? process.cwd();
      const inheritedThinking = resolveInheritedThinking();
      const inheritedModel = resolveInheritedModel(ctx);
      const projectTrusted = ctx?.isProjectTrusted?.() ?? false;

      // `id` is an internal field; the tool schema never advertises it. Strip a
      // model-supplied value so it cannot become `--session-id <parent-session>`
      // and open an existing (possibly parent) session as the child.
      const cleanInput: SubagentInput = { ...input };
      delete cleanInput.id;
      const item = normalizeTask(cleanInput);
      const agentCfg = resolveAgentRole(cwd, item.agent, projectTrusted);

      const childSessionId = item.continueSession || item.id || `sub_${randomBytes(6).toString("hex")}`;
      const launchCwd = item.cwd ? resolve(cwd, item.cwd) : cwd;
      const taskId = `sub_${randomBytes(6).toString("hex")}`;

      // Isolation is a strict guarantee: a worktree that cannot be created fails
      // the call, and the child never runs unisolated (ADR 0005).
      const worktree = item.isolation === "worktree" ? await createWorktree(launchCwd, taskId) : undefined;
      if (worktree) worktreeRepos.add(launchCwd);
      const childCwd = worktree ? worktree.workPath : launchCwd;
      const effectiveTask = worktree && !item.continueSession
        ? `${isolationNote(launchCwd, childCwd)}\n\n${item.task}`
        : item.task;
      const effectiveCwd = worktree && !item.continueSession
        ? childCwd
        : item.cwd
          ? resolve(cwd, item.cwd)
          : undefined;

      syncContext(ctx);
      const sessionId =
        ctx?.sessionManager?.getSessionId?.() ?? completions.sessionId() ?? "default";
      if (item.continueSession && !ctx?.sessionManager?.getSessionId?.() && !completions.sessionId()) {
        throw new Error("Cannot verify resume ownership without a parent session id.");
      }
      const resumeFromCwd = continuationOf?.transcriptCwd;
      let lease: ReturnType<typeof acquireSubagentSession>;
      try {
        lease = acquireSubagentSession(childCwd, resolveAgentDir(childCwd), childSessionId, sessionId, Boolean(item.continueSession), resumeFromCwd);
      } catch (error) {
        // Nothing has run in the worktree yet, so it is discarded rather than settled.
        const leftover = worktree ? await discardWorktree(launchCwd, worktree.path) : undefined;
        const reason = error instanceof Error ? error.message : String(error);
        throw leftover && worktree ? new Error(`${reason} (the unused worktree at ${worktree.path} could not be removed: ${leftover})`) : error;
      }
      const controller = new AbortController();

      const record: SubagentTaskRecord = {
        id: taskId,
        sessionId: childSessionId,
        parentSessionId: sessionId,
        description: describeTask(item),
        agent: item.agent,
        status: "running",
        output: "",
        startedAt: Date.now(),
        controller,
        notifyOnExit: true,
        done: Promise.resolve(),
      };

      record.cwd = childCwd;
      if (worktree) {
        record.worktree = { settled: false, repoCwd: launchCwd, worktreePath: worktree.path };
        record.transcriptCwd = childCwd;
      }
      if (resumeFromCwd) record.transcriptCwd = resumeFromCwd;
      record.revivedFrom = continuationOf?.id;
      record.budget = { maxTurns: item.maxTurns, timeoutMs: item.timeoutMs, stallTimeoutMs: item.stallTimeoutMs };
      record.tools = item.tools;
      // Every exit path settles the worktree before the task is completed, so the
      // completion notice can name the branch the work was preserved on.
      const settleWorktree = async (): Promise<WorktreeCleanupResult | undefined> => {
        if (!worktree || !record.worktree || record.worktree.settled) return undefined;
        const result = await cleanupWorktree(launchCwd, worktree, describeTask(item));
        record.worktree = { settled: true, repoCwd: launchCwd, worktreePath: worktree.path, result };
        return result;
      };
      try {
        if (ensurePrivateDir(SUBAGENT_ORPHAN_DIR)) {
          const dir = mkdtempSync(join(SUBAGENT_ORPHAN_DIR, `run-${process.pid}-`));
          if (/[\r\n]/.test(dir)) rmSync(dir, { recursive: true });
          else {
            record.asyncRun = { dir };
            writeContinuationRecord(dir, record);
          }
        }
      } catch {}
      subagentManager.register(record);

      const runCfg = resolveRunConfig(
        { ...item, cwd: effectiveCwd, id: childSessionId },
        agentCfg,
        inheritedThinking,
        inheritedModel,
        isCodemodeActive(pi),
      );
      runCfg.resumeSessionFile = lease.sessionFile;
      // A fresh child is marked as spawned by another session; a continued
      // session already knows the relationship from its own history.
      const prompt = item.continueSession
        ? buildSubagentPrompt(effectiveTask, agentCfg)
        : ["You are a subagent spawned by another session.", buildSubagentPrompt(effectiveTask, agentCfg)].join("\n\n");
      const runCwd = runCfg.cwd || cwd;

      const execution = rpcRunner.run({
        cwd,
        prompt,
        config: runCfg,
        runId: item.agent,
        agent: item.agent,
        promptSummary: effectiveTask,
        sessionId: childSessionId,
        agentDir: resolveAgentDir(runCwd),
        signal: controller.signal,
        onProgress: (progress) => subagentManager.setProgress(taskId, progress),
        onControl: (control) => { record.control = control; },
      })
        .then(async (res) => {
          const cleanup = await settleWorktree();
          subagentManager.complete(
            taskId,
            cleanup ? `${res.output}\n\n${describeWorktreeOutcome(cleanup)}` : res.output,
            res.failed,
            controller.signal.aborted,
            res.limit,
            res.progress,
          );
        })
        .catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const cleanup = await settleWorktree();
          subagentManager.complete(
            taskId,
            cleanup ? `${msg}\n\n${describeWorktreeOutcome(cleanup)}` : msg,
            true,
            controller.signal.aborted,
          );
        })
        .finally(lease.release);

      record.done = execution;
      publishAsyncRunStatus(record);

      return {
        content: [
          {
            type: "text",
            text: [
              (continuationOf
                ? `Continuation of settled task ${continuationOf.id} (new task ID: ${taskId}, sessionID: ${childSessionId}).`
                : `Subagent started (task ID: ${taskId}, sessionID: ${childSessionId}).`),
              "status: running",
              "Its full result will arrive as a new message. Do not sleep, poll, ask it for status, or duplicate its work; continue on non-overlapping tasks, or end your turn if there is nothing else to do.",
            ].join("\n"),
          },
        ],
        // The transcript's launch record doubles as the durable pointer to the
        // child session. Clone-safe strings only; sessionFile is included once
        // the file is already known on disk (a continuation), and omitted on a
        // fresh launch where replay locates it from sessionId + cwd.
        details: {
          id: taskId,
          status: "running",
          agent: record.agent,
          description: record.description,
          sessionId: childSessionId,
          cwd: childCwd,
          ...(lease.sessionFile && { sessionFile: lease.sessionFile }),
          ...(record.asyncRun && { mode: "single", runId: taskId, asyncId: taskId, asyncDir: record.asyncRun.dir, results: [] }),
          ...(continuationOf && { revivedFrom: continuationOf.id }),
        },
      };
  }

  // Continuation Message (ADR 0002): the task settled, so this starts a new Async Run of the
  // same child session with a fresh budget, linked to the settled task by revivedFrom. Shared by
  // the subagent_steer tool and the /subagent steer command.
  continueSettledTask = async (task, message, ctx) => {
    // A continuation never gets a worktree (ADR 0005): a fresh copy would not hold
    // the task's edits, so one that left work is refused and one that left none
    // continues in the parent's checkout.
    const refusal = continuationRefusal(task);
    if (refusal) throw new Error(refusal);
    const continued = await executeSubagent(
      "continuation",
      {
        agent: task.agent ?? FALLBACK_ROLE,
        task: message,
        description: /^Continue(?:\s|$)/i.test(task.description) ? task.description : `Continue ${task.description}`,
        cwd: task.worktree ? task.worktree.repoCwd : task.cwd,
        continueSession: task.sessionId,
        maxTurns: task.budget?.maxTurns,
        timeoutMs: task.budget?.timeoutMs,
        stallTimeoutMs: task.budget?.stallTimeoutMs,
        tools: task.tools,
      },
      undefined,
      undefined,
      ctx,
      task,
    );
    return { id: String((continued.details as { id?: string }).id), details: continued.details };
  };

  const findSessionTask = (
    id: string,
    ctx?: PiExtensionContext,
  ): BackgroundSubagentTask | undefined => {
    if (!id) return undefined;
    const sessionId =
      ctx?.sessionManager?.getSessionId?.() ?? completions.sessionId() ?? "default";
    const task =
      subagentManager.get(id) ??
      rehydrateInterruptedTask(id, sessionId) ??
      subagentManager.get(id);
    return task && task.parentSessionId === sessionId ? task : undefined;
  };

  pi.registerTool?.({
    name: "subagent_steer",
    label: "Steer Subagent",
    description:
      "Send a message to one subagent task by id. To a running task it is a Steer Message: Pi incorporates it at the next safe point without interrupting the current tool or restarting the task (a queued receipt means Pi accepted it, not that the model has consumed it). To a task that already settled — completed, failed, or stopped at a budget limit — it is a Continuation Message: it starts a new run of the same child session with a fresh budget and returns a new task id linked by revivedFrom.",
    promptSnippet: "Steer one running subagent task, or continue a settled one with a Continuation Message.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
        message: { type: "string", minLength: 1, description: "Guidance to incorporate at the next safe point; for a settled task, the continuation request (e.g. 'Continue remaining work')." },
      },
      required: ["id", "message"],
      additionalProperties: false,
    },
    execute: async (
      _id: string,
      input: { id?: string; message?: string },
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
      const task = findSessionTask(String(input?.id ?? "").trim(), ctx);
      if (!task)
        throw new Error(`No subagent task found with id "${input?.id}".`);
      const message = String(input?.message ?? "").trim();
      if (!message) throw new Error("The message must not be empty.");
      if (task.status !== "running") {
        const continued = await continueSettledTask(task, message, ctx);
        return {
          content: [
            {
              type: "text",
              text: [
                `Task ${task.id} already settled (${task.status}); the message was sent as a Continuation Message, starting a new run of the same child session (${task.sessionId}).`,
                `New task ID: ${continued.id}. Its full result will arrive as a new message. Do not sleep, poll, ask it for status, or duplicate its work; continue on non-overlapping tasks, or end your turn if there is nothing else to do.`,
              ].join("\n"),
            },
          ],
          details: continued.details,
        };
      }
      const disposition = await subagentManager.steer(task.id, message);
      return {
        content: [{ type: "text", text: formatSteerReceipt(task.id, disposition) }],
        details: { ...toMessageDetails(task), steerDisposition: disposition },
      };
    },
  });

  pi.registerTool?.({
    name: "subagent_status",
    label: "Subagent Status",
    description:
      "Check one subagent task by id: status, elapsed time, current activity (running tool, turns, token/cost, model), recent tool calls, and the child session log path — read that file for the full model behaviour history. The full result is reported automatically as a new message when the task completes, so don't poll.",
    promptSnippet: "Check one subagent task.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (
      _id: string,
      input: { id?: string },
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
      const task = findSessionTask(String(input?.id ?? "").trim(), ctx);
      if (!task)
        throw new Error(`No subagent task found with id "${input?.id}".`);
      const status = formatSubagentTaskStatus(task);
      const text =
        task.status === "running"
          ? `${status}\nResult arrives as a new message when it completes.`
          : status;
      return {
        content: [{ type: "text", text }],
        details: toMessageDetails(task),
      };
    },
  });

  pi.registerTool?.({
    name: "subagent_stop",
    label: "Stop Subagent",
    description:
      "Stop a running subagent task by id. The child is cancelled and the call returns at once; the cancellation notice arrives later as its own message. A task that has already settled is reported as such rather than stopped. Use it when the task is on the wrong track or no longer needed: a task stopped at a budget limit is a resumable failure, and subagent_steer continues it with a fresh budget. The id comes from the subagent call or subagent_status.",
    promptSnippet: "Stop one subagent task.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (
      _id: string,
      input: { id?: string },
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
      const task = findSessionTask(String(input?.id ?? "").trim(), ctx);
      if (!task)
        throw new Error(`No subagent task found with id "${input?.id}".`);
      if (task.status !== "running" || !subagentManager.stop(task.id)) {
        const settled = subagentManager.get(task.id) ?? task;
        return {
          content: [
            {
              type: "text",
              text: `[${settled.id}] is already ${settled.status}; nothing to stop.`,
            },
          ],
          details: toMessageDetails(settled),
        };
      }
      const stopped = subagentManager.get(task.id) ?? task;
      return {
        content: [
          {
            type: "text",
            text: `Stopped ${stopped.id} (${stopped.agent ?? "subagent"}).`,
          },
        ],
        details: toMessageDetails(stopped),
      };
    },
  });

  pi.on?.("before_agent_start", (event, ctx) => {
    syncContext(ctx);
    trackSessionModel(ctx?.model);
    // Keep the guard even though the host type declares systemPromptOptions: this handler
    // runs before every agent run, so a host that omitted it would throw on every turn
    // rather than degrade to a roster-free prompt.
    const sections = isObj(event)
      ? ((event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections)
      : undefined;
    if (!sections) return;
    const activeRoster = buildAgentRosterText(ctx?.cwd ?? process.cwd(), ctx?.isProjectTrusted?.() ?? false);
    // Patch the roster section instead of returning a replacement prompt: Pi diffs the
    // sections and appends one patch message, so the rest of the cached prefix survives.
    if (activeRoster) sections[ROSTER_SECTION] = `Available subagent roles for this session:\n${activeRoster}`;
    else delete sections[ROSTER_SECTION];
  });

  pi.on?.("model_select", (event) => {
    const ev = event as { model?: { provider?: string; id?: string } };
    trackSessionModel(ev?.model);
  });

  pi.on?.("thinking_level_select", (event) => {
    const ev = event as { level?: string };
    if (ev?.level) activeParentThinking = ev.level;
  });
}

export function formatSubagentExitMessage(task: BackgroundSubagentTask): string {
  const state = task.status === "succeeded" ? "completed" : task.status;
  const body: string[] = [
    task.output.trim() ? task.output : "Subagent completed without a text response.",
  ];

  // opencode appends the child's still-running background work to the completion
  // notice. In this repository the child is an isolated Pi process, so its own
  // background tasks stop when it exits; what the parent can still act on is the
  // work running in the parent session, read from the shared registry.
  const work = runningBackgroundWork(task.parentSessionId);
  if (work.length > 0) {
    body.push(
      [
        "Background work still running:",
        ...work.map(
          (item) => `- ${item.kind} (${item.id}): ${oneLine(item.label, 100)}`,
        ),
      ].join("\n"),
    );
  }
  body.push("Background tasks started by the child, if any, stop when its process exits.");

  const run = task.progress?.run;
  const log = run ? sessionLogPath(run) : undefined;
  if (log) {
    body.push(`Session log (full model behaviour history):\n- ${run!.agent}: ${log}`);
  }

  const sessionId = task.sessionId ?? run?.sessionId ?? task.id;
  return `<subagent sessionID="${escapeAttribute(sessionId)}" state="${state}" description="${escapeAttribute(task.description)}">\n${body.join("\n\n")}\n</subagent>`;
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
