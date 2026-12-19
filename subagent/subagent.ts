import { spawn } from "node:child_process";
import { cleanupWorktree, createWorktree, describeWorktreeOutcome, discardWorktree, pruneWorktrees, sweepOrphanedWorktrees, type WorktreeCleanupResult } from "./worktree.js";
import { chmodSync, readdirSync, readFileSync, realpathSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { getAgentDir, getPackageDir, type ExtensionAPI, type ExtensionCommandContext, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
  registerBackgroundWork,
  registerCompletionSource,
  runningBackgroundWork,
  type BackgroundWorkItem,
  type Completion,
} from "../shared/completion-delivery.js";
import { EMPTY_KILL_RESULT, killBackgroundTasksOwnedBy, killBackgroundTasksOwnedBySync, type KillOwnedBackgroundResult } from "../shared/background-journals.js";
import { killProcessTree, killProcessTreeSync, approximateProcessStartMs, createProcessStartMatcher } from "../shared/process-tree.js";

export interface AgentConfig {
  description?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  systemPrompt?: string;
  maxTurns?: number;
  timeoutMs?: number;
  /** Stall watchdog window in ms; 0 disables it. Absent: DEFAULT_STALL_TIMEOUT_MS. */
  stallTimeoutMs?: number;
}

export const BUILTIN_AGENTS_DIR = fileURLToPath(new URL("./agents", import.meta.url));

export function listBuiltinAgentNames(): string[] {
  try {
    return readdirSync(BUILTIN_AGENTS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name.slice(0, -3).trim().toLowerCase())
      .filter(Boolean)
      .sort();
  } catch {
    return [];
  }
}

export const SUBAGENT_GUIDE_PROMPT = [
  "User invoked /subagent-config to configure subagent roles.",
  "",
  "## How to respond",
  "- If there is no user request below, do not call any tool and do not ask questions or offer multiple-choice options. Reply in the user's language with three short parts: (1) Background: a table of the current roles from \"Current roles\" (source, model, thinking; mention maxTurns/timeoutMs only if set); (2) What can be changed: model and thinking per role (the common case), plus the other keys listed under Facts, or a new custom role; (3) Invite the user to describe the change in plain language, with one example such as \"explore: Flash model, lowest thinking; general: leave model, thinking high\". Then stop and wait.",
  "- If there is a user request, carry it out directly. Do not ask the user to choose from options, and do not use an ask/question tool. When a loose model name matches several models, pick the best match and say in the report which one you picked.",
  "- Change only the fields the user named, for only the roles they named. Fields and roles they did not mention keep their current values, even when you were just told to set a similar field on another role. Read each clause of the request separately and attach it to the role it names.",
  "- Afterwards, report in a short before/after list per changed role (field: old -> new) and the file you wrote. Do not repeat the unchanged roles.",
  "",
  "## Facts so you do not need to look anything up",
  "- Do not read Pi docs, dist files, or other sessions to learn this format; everything needed is below.",
  "- A role is a Markdown file with YAML frontmatter. Global: ~/.pi/agent/agents/<role>.md. Project: .pi/agents/<role>.md (trusted projects only; overrides global). Write global unless the user says project.",
  "- Built-in roles: explore (read-only codebase search), general (multi-step tasks). Map the user's wording to a role by meaning, in whatever language they use. To change one, create or edit a file with the same name. Frontmatter is a partial override merged onto the built-in: omitted keys keep the built-in default, so a file holding just `model` or `thinking` is correct and complete. Never copy the built-in prompt body into it.",
  "- Edit an existing override file in place: read it first, change only the requested keys, keep every other key and the body. Create the file only when it does not exist. If the user asks to go back to default or \"inherit\", delete that key; if the frontmatter becomes empty and the body is empty too, delete the file.",
  "- Keys: description, model, thinking, tools (comma-separated), maxTurns, timeoutMs, stallTimeoutMs (0 disables the stall watchdog). The Markdown body is the role's system prompt.",
  "- `model` is `<provider>/<model>`: the first two columns of a `pi --list-models [search]` row joined with `/` (the model column may itself contain `/`). Resolve a loose name like \"flash\" by running `pi --list-models <word>` once and using the matching row. Never guess ids. If an existing `model` value ends in `:<level>`, that suffix also sets thinking: keep the two consistent when changing either.",
  "- `thinking` is one of off, minimal, low, medium, high, xhigh, max. \"Lowest\" means minimal. Write the level the user asked for even if the role's model does not offer it: Pi maps it to the nearest supported level at run time, so do not check model capabilities.",
  "- Omitting `model` means the role follows the main session's model; omitting `thinking` follows the main session's level only when the role's model is the main session's model (omitted or named explicitly), otherwise the model's default.",
].join("\n");

/** What the child will actually get, for the config listing: a level in the role document, the
 * parent's level when the child runs the parent's model, or that model's own default. */
function agentThinkingLabel(config: { model?: string; thinking?: string }, parentModel?: string): string {
  if (config.thinking) return config.thinking;
  const level = /:(off|minimal|low|medium|high|xhigh|max)$/i;
  const roleModel = config.model?.replace(level, "");
  if (roleModel && roleModel !== parentModel?.replace(level, "")) return "child default";
  return "inherit";
}

function describeActiveRolesForPrompt(cwd: string, projectTrusted: boolean, parentModel?: string): string {
  const names = listDiscoveredAgentNames(cwd, projectTrusted);
  if (names.length === 0) return "(none)";
  const builtins = new Set(listBuiltinAgentNames());
  return names
    .map((name) => {
      const { config, sourcePath } = findAgentDefinition(cwd, name, projectTrusted);
      const parts = [
        builtins.has(name) ? (sourcePath && !sourcePath.startsWith(BUILTIN_AGENTS_DIR) ? `built-in overridden by ${sourcePath}` : "built-in default") : (sourcePath ?? "custom"),
        `model=${config.model ?? "inherit"}`,
        `thinking=${agentThinkingLabel(config, parentModel)}`,
        `tools=${config.tools ? config.tools.join(",") : "inherit"}`,
        `maxTurns=${config.maxTurns ?? "none"}`,
        `timeoutMs=${config.timeoutMs ? fmtDur(config.timeoutMs) : "none"}`,
      ];
      return `- ${name} (${parts.join(", ")})`;
    })
    .join("\n");
}

export async function runSubagentConfigCommand(
  pi: Pick<ExtensionAPI, "sendUserMessage">,
  args = "",
  ctx?: Pick<PiExtensionContext, "cwd" | "isProjectTrusted" | "model">,
): Promise<void> {
  const cwd = ctx?.cwd ?? process.cwd();
  const trusted = ctx?.isProjectTrusted?.() ?? true;
  const parentModel = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const activeSummary = `Current roles:\n${describeActiveRolesForPrompt(cwd, trusted, parentModel)}`;
  const trimmed = args.trim();
  const message = trimmed
    ? `${SUBAGENT_GUIDE_PROMPT}\n\n${activeSummary}\n\nUser request: ${trimmed}`
    : `${SUBAGENT_GUIDE_PROMPT}\n\n${activeSummary}`;
  pi.sendUserMessage(message);
}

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

export interface PiRunConfig {
  model?: string;
  thinking?: string;
  tools?: string[];
  cwd?: string;
  /** Session display name, derived from the call's description. */
  name?: string;
  sessionId?: string;
  resumeSession?: string;
  /** Verified transcript path; only the extension entry may supply it. */
  resumeSessionFile?: string;
  timeoutMs?: number;
  maxTurns?: number;
  /** Stall watchdog window in ms; 0 disables it. */
  stallTimeoutMs?: number;
  env?: Record<string, string>;
}



const MAX_AGENT_NAME_LENGTH = 128;

export function isValidAgentName(value: string): boolean {
  const name = value.trim();
  return (
    name.length > 0 &&
    name.length <= MAX_AGENT_NAME_LENGTH &&
    !/[\u0000-\u001F\u007F-\u009F\u2028\u2029\\/]/.test(name) &&
    !name.includes("..")
  );
}

export function parsePositiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** Like parsePositiveInt, but keeps 0 (it is meaningful for the stall watchdog: disabled). */
export function parseNonNegativeInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

export function listDiscoveredAgentNames(cwd: string, projectTrusted = false): string[] {
  const seen = new Set<string>(listBuiltinAgentNames());
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || getAgentDir();
  const dirs = [
    join(homedir(), ".pi", "agents"),
    join(agentDir, "agents"),
    ...(projectTrusted ? [join(cwd, ".pi", "agents")] : []),
  ];
  for (const dir of dirs) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (!entry.name.toLowerCase().endsWith(".md")) continue;
        const name = entry.name.slice(0, -3).trim().toLowerCase();
        if (isValidAgentName(name)) seen.add(name);
      }
    } catch {}
  }
  return Array.from(seen).sort();
}

// ── Constants ─────────────────────────────────────────────────────────
const MAX_TAIL = 256 * 1024;
const MAX_TOOL_ARG_CHARS = 2048;
const MAX_TOOLS = 256;
const ABORT_KILL_GRACE_MS = 1500;
const POST_EXIT_PIPE_GRACE_MS = 150;

// Active Subagent children live in a process-global map so /reload and a second module copy
// share them. On normal process exit (no session_shutdown), kill them synchronously on POSIX
// and best-effort on Windows instead of leaving orphaned child Pi processes behind.
const ACTIVE_CHILDREN_KEY = Symbol.for("pi-subagent.active-children");
const CHILD_EXIT_HOOK_KEY = Symbol.for("pi-subagent.exit-hook");
const subagentGlobals = globalThis as unknown as Record<symbol, unknown>;
const activeSubagentChildren = (subagentGlobals[ACTIVE_CHILDREN_KEY] ??= new Map<number, number | undefined>()) as Map<number, number | undefined>;
if (!subagentGlobals[CHILD_EXIT_HOOK_KEY]) {
  subagentGlobals[CHILD_EXIT_HOOK_KEY] = true;
  process.on("exit", () => {
    for (const [pid, childStartMs] of activeSubagentChildren) {
      try { killBackgroundTasksOwnedBySync(pid, { ownerStartMs: childStartMs }); } catch {}
      if (process.platform === "win32") {
        try {
          spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            detached: true,
          }).unref();
        } catch {}
      } else {
        killProcessTreeSync(pid);
      }
    }
  });
}
const THROTTLE_MS = 300;
const MAX_FALLBACK_OUTPUT_CHARS = 8192;
// No default turn or wall-clock budget (ADR 0002): a child runs until it settles, until the
// caller or role document opts into maxTurns / timeoutMs, or until it stops making progress.
// Progress is any event from the child (a streamed delta, a tool starting or ending, a turn);
// silence for this long is a stall, handled like any other limit.
export const DEFAULT_STALL_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/** Child events that count as progress for the stall watchdog. */
const PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  "agent_start", "turn_start", "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end", "auto_retry_start",
]);
const SETTLED_HISTORY_LIMIT = 100;
const EXIT_BATCH_CHAR_LIMIT = 50_000;
const RESULT_FILE_CHAR_THRESHOLD = 40_000;

let toolCallCounter = 0;

// ── State types ───────────────────────────────────────────────────────
export type RunStatus =
  "pending" | "running" | "succeeded" | "failed" | "cancelled";
/** Why an Async Run ended at a budget limit (ADR 0002): a resumable failure, never a cancel. */
export type LimitReason = "max_turns" | "timeout" | "stall" | "interrupted";
/** A run-level budget; every field is optional (ADR 0002: no defaults). */
export type SubagentBudget = { maxTurns?: number; timeoutMs?: number; stallTimeoutMs?: number };
/** Why a run failed at a budget limit, with the parent-facing sentence for it. */
export type RunLimit = { reason: LimitReason; text: string };
/** Additive status.json flag per limit reason (pi-subagents vocabulary; "interrupted" is ours). */
const LIMIT_FLAG: Record<LimitReason, string> = {
  max_turns: "turnBudgetExceeded",
  timeout: "timedOut",
  stall: "stalled",
  interrupted: "interrupted",
};
/** Short label for error messages. */
const LIMIT_LABEL: Record<LimitReason, string> = {
  max_turns: "reached max turns",
  timeout: "timed out",
  stall: "stalled",
  interrupted: "was interrupted",
};
/** The role a Continuation Message launches with when the settled task carries none. */
const FALLBACK_ROLE = "general";
export type ToolStatus = "running" | "succeeded" | "failed";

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
  step?: number;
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
  runs: RunState[];
}

function activeRun(d: ProgressDetails): RunState | undefined {
  return d.runs.find((r) => r.status === "running") ?? d.runs.at(-1);
}

function splitModelThinking(model?: string, fallbackThinking?: string) {
  const m = model?.match(/^(.*):(off|minimal|low|medium|high|xhigh|max)$/i);
  return {
    model: m ? m[1] : model,
    thinking: (m?.[2] ?? fallbackThinking)?.toLowerCase(),
  };
}

function modelLabel(r: RunState): string | undefined {
  const { model, thinking } = splitModelThinking(r.model, r.thinking);
  if (!model) return undefined;
  return thinking && thinking !== "off" ? `${model}(${thinking})` : model;
}

function applyRunConfig(r: RunState, cfg: PiRunConfig) {
  const parsed = splitModelThinking(cfg.model, cfg.thinking);
  r.model = parsed.model;
  r.thinking = parsed.thinking;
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

export function listSessionDir(dir: string): string[] | undefined {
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
  const agentDir =
    run.agentDir ?? (process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"));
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
export function readJsonFile(path: string): JsonObject | undefined {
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

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function readText(p: string): string {
  try {
    return readFileSync(p, "utf-8");
  } catch {
    return "";
  }
}

export function exists(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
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

function appendTail(cur: string, next: string, max: number): string {
  if (!next) return cur;
  const c = cur + next;
  return c.length <= max ? c : c.slice(-max);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) =>
      isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : "",
    )
    .join("");
}

function extractThinking(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((b) =>
      isObj(b) && b.type === "thinking" && typeof b.thinking === "string"
        ? b.thinking
        : "",
    )
    .join("\n");
}

function newUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    ctxTokens: 0,
    turns: 0,
  };
}

function newRun(
  id: string,
  agent: string,
  prompt: string,
  sessionId: string,
  step?: number,
): RunState {
  return {
    id,
    agent,
    prompt: oneLine(prompt, 120) || "(empty)",
    sessionId,
    step,
    status: "pending",
    finalText: "",
    textTail: "",
    thinkingTail: "",
    stderrTail: "",
    tools: [],
    usage: newUsage(),
  };
}

function cloneProgress(d: ProgressDetails): ProgressDetails {
  return {
    ...d,
    runs: d.runs.map((r) => ({
      ...r,
      tools: r.tools.map((t) => ({ ...t })),
      usage: { ...r.usage },
    })),
  };
}

function oneLine(v: unknown, max = 80): string {
  return String(v || "...")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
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
  if (name === "edit" && Array.isArray(a.edits))
    summary.edits = `${a.edits.length} edit(s)`;
  if (name === "write" && "content" in a)
    summary.content = `<${String(a.content ?? "").length} chars>`;
  const json = JSON.stringify(
    Object.keys(summary).length ? summary : { tool: name },
  );
  return json.length <= MAX_TOOL_ARG_CHARS
    ? json
    : json.slice(0, MAX_TOOL_ARG_CHARS);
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

// ── Pi CLI Resolution ─────────────────────────────────────────────────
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
        return candidates.find(exists);
      }
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function resolvePiCli(): { command: string; args: string[] } {
  const envCli = str(process.env.PI_CLI_JS);
  if (envCli) {
    const p = resolve(envCli);
    if (!exists(p)) throw new Error(`PI_CLI_JS missing: ${p}`);
    return { command: process.execPath, args: [p] };
  }
  const entry = str(process.argv[1]) ? resolve(process.argv[1]!) : undefined;
  for (const candidate of [entry, (() => { try { return entry ? realpathSync(entry) : undefined; } catch { return undefined; } })()]) {
    if (!candidate || !exists(candidate)) continue;
    if (/^cli\.[cm]?js$/i.test(basename(candidate))) return { command: process.execPath, args: [candidate] };
    if (/^(?:rpc-entry|cli-runtime)\.[cm]?js$/i.test(basename(candidate)) && exists(join(dirname(candidate), "cli.js"))) {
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

// ── Agent file parsing ────────────────────────────────────────────────
function splitFM(c: string) {
  c = c.replace(/^\uFEFF/, "");
  const m = c.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return m
    ? { fm: m[1] ?? "", body: c.slice(m[0].length) }
    : { fm: "", body: c };
}

export function parseAgentFile(filePath: string): AgentConfig {
  const text = readText(filePath);
  if (!text) return {};
  const { fm, body } = splitFM(text);
  const cfg: AgentConfig = { systemPrompt: body.trim() || undefined };
  for (const rawLine of fm.split(/\r?\n/)) {
    const m = rawLine.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1] ?? "",
      v = (m[2] ?? "").trim().replace(/^["']|["']$/g, "");
    if (k === "model") cfg.model = v || undefined;
    else if (k === "description") cfg.description = v || undefined;
    else if (k === "thinking") cfg.thinking = v || undefined;
    else if (k === "tools") {
      cfg.tools = v
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    }
    // A role document is untrusted user input, so budget keys go through the same
    // strict positive-integer gate as settings: "maxTurns: abc" is dropped, not 0.
    else if (k === "maxTurns") cfg.maxTurns = parsePositiveInt(Number(v));
    else if (k === "timeoutMs") cfg.timeoutMs = parsePositiveInt(Number(v));
    // stallTimeoutMs admits 0: a role document can opt out of the stall watchdog.
    else if (k === "stallTimeoutMs") cfg.stallTimeoutMs = parseNonNegativeInt(Number(v));
  }
  return cfg;
}

export function findAgentDefinition(
  cwd: string,
  agentName?: string,
  projectTrusted = true,
): { config: AgentConfig; found: boolean; sourcePath?: string } {
  if (!agentName || !isValidAgentName(agentName)) return { config: {}, found: false };
  const sanitized = agentName
    .replace(/[\\/]/g, "")
    .replace(/\.\./g, "")
    .trim()
    .toLowerCase();
  if (!sanitized) return { config: {}, found: false };
  const baseName = sanitized.endsWith(".md") ? sanitized : `${sanitized}.md`;
  const agentHome =
    process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const builtinPath = join(BUILTIN_AGENTS_DIR, baseName);
  const baseConfig = exists(builtinPath) ? parseAgentFile(builtinPath) : undefined;
  const userCandidates = [
    ...(projectTrusted ? [join(cwd, ".pi", "agents", baseName)] : []),
    join(agentHome, "agents", baseName),
    join(homedir(), ".pi", "agents", baseName),
  ];
  for (const p of userCandidates) {
    if (exists(p)) {
      const userConfig = parseAgentFile(p);
      return {
        config: baseConfig
          ? {
              ...baseConfig,
              ...Object.fromEntries(Object.entries(userConfig).filter(([, v]) => v !== undefined)),
            }
          : userConfig,
        found: true,
        sourcePath: p,
      };
    }
  }
  if (baseConfig) {
    return { config: baseConfig, found: true, sourcePath: builtinPath };
  }

  return { config: {}, found: false };
}

/**
 * Load the agent document for a role, rejecting unknown names. A wrong role
 * name must not silently degrade to a role-less child: the caller asked for
 * specific tools/thinking and would get a different agent without knowing. The
 * error lists the available roles so the caller can correct itself.
 *
 * Omitting `agent` means no role at all: the child is a plain pi process that
 * inherits the parent model/thinking and pi's default toolset, with no system
 * prompt of ours prepended. There is no hidden default role to keep in sync.
 */
export function resolveAgentRole(
  cwd: string,
  agentName?: string,
  projectTrusted: boolean = true,
): AgentConfig {
  const name = typeof agentName === "string" ? agentName.trim() : "";
  if (!name)
    throw new Error(
      "'agent' is required: pass the name of a role from the roster in the system prompt.",
    );
  if (!isValidAgentName(name)) {
    throw new Error("Invalid agent role name: use at most 128 characters and no control or line-separator characters.");
  }
  const { config, found } = findAgentDefinition(cwd, name, projectTrusted);
  if (found) return config;
  const known = listDiscoveredAgentNames(cwd, projectTrusted);
  throw new Error(
    `Unknown agent role "${name}". Available roles: ${known.join(", ") || "(none)"}. ` +
      "Use one of the roles above.",
  );
}

/** System-prompt section carrying the per-session role roster. The single authority for
 * the role list: mutating this section lets Pi patch it, where a returned `systemPrompt`
 * would replace the whole prompt and cost the cached prefix. */
export const ROSTER_SECTION = "subagent-roles";

/**
 * Roster of selectable agent roles for the system-prompt section, in the spirit of
 * tintinweb's typeList: one line per role, the name plus the role document's
 * `description:` frontmatter — a trigger sentence written for the dispatching
 * model ("Use it to…"), not a property label. Documents without a description
 * and settings-only roles use the default trigger. The required `agent` field
 * selects the role explicitly.
 */
export function buildAgentRosterText(cwd: string, projectTrusted = false): string {
  return listDiscoveredAgentNames(cwd, projectTrusted)
    .map((name) => {
      const description = findAgentDefinition(cwd, name, projectTrusted).config.description?.trim();
      return `- ${name}: ${description ?? "This subagent should only be called when explicitly requested."}`;
    })
    .join("\n");
}

/**
 * Determines whether the parent session is actively using codemode.
 * Prioritizes dynamic active tools in the session; falls back to static settings.
 */
export function isCodemodeActive(pi?: unknown): boolean {
  try {
    const piAny = pi as {
      getSettings?: () => { codemode?: { mode?: string }; defaultTools?: string[] };
      getActiveTools?: () => string[];
    };
    const active = piAny?.getActiveTools?.();
    if (Array.isArray(active)) {
      return active.includes("codemode");
    }
    const settings = piAny?.getSettings?.();
    if (settings?.codemode?.mode === "only") return true;
    const defaultTools = settings?.defaultTools;
    if (Array.isArray(defaultTools)) {
      return defaultTools.includes("+codemode") || defaultTools.includes("codemode");
    }
  } catch {
    // fallback
  }
  return false;
}

export function resolveRunCfg(
  item: Partial<SubagentTaskItem>,
  agentCfg: AgentConfig,
  inheritedThinking?: string,
  inheritedModel?: string,
  inheritCodemode?: boolean,
): PiRunConfig {
  const THINKING_LEVELS = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  const normalize = (v: unknown): string | undefined => {
    const s = typeof v === "string" && v.trim() ? v.trim().toLowerCase() : "";
    return THINKING_LEVELS.includes(s) ? s : undefined;
  };
  const suffixRe = /:(off|minimal|low|medium|high|xhigh|max)$/i;

  const agentModel = str(agentCfg.model);
  const rawModel = agentModel ?? str(inheritedModel);
  const agentSuffixThinking = normalize(agentModel?.match(suffixRe)?.[1]);

  const baseModel = rawModel?.replace(suffixRe, "");
  // The parent's thinking level is a per-model setting: carrying it onto a model the role chose
  // forces a level tuned for a different one. Inherit it only when the model is that same model,
  // whether inherited or named explicitly by the role.
  const sameModel = agentModel === undefined || baseModel === str(inheritedModel)?.replace(suffixRe, "");
  const thinking =
    normalize(agentCfg.thinking) ??
    agentSuffixThinking ??
    (sameModel ? normalize(inheritedThinking) : undefined);

  const rawTools = item.tools ?? agentCfg.tools;
  const tools =
    inheritCodemode && rawTools && rawTools.length > 0 && !rawTools.includes("codemode")
      ? ["codemode", ...rawTools]
      : rawTools;
  const cwd = item.cwd ? resolve(item.cwd) : undefined;
  const resumeSession = str(item.continueSession);
  const sessionId = item.id ? str(item.id) : undefined;
  const maxTurns = parsePositiveInt(item.maxTurns) ?? parsePositiveInt(agentCfg.maxTurns);
  const rawTimeoutMs = parsePositiveInt(item.timeoutMs) ?? parsePositiveInt(agentCfg.timeoutMs);
  const timeoutMs = rawTimeoutMs === undefined ? undefined : Math.min(rawTimeoutMs, MAX_TIMER_MS);
  const rawStallTimeoutMs =
    parseNonNegativeInt(item.stallTimeoutMs) ?? parseNonNegativeInt(agentCfg.stallTimeoutMs) ?? DEFAULT_STALL_TIMEOUT_MS;
  const stallTimeoutMs = rawStallTimeoutMs === 0 ? 0 : Math.min(rawStallTimeoutMs, MAX_TIMER_MS);

  return {
    model: baseModel && thinking ? `${baseModel}:${thinking}` : baseModel || rawModel || undefined,
    thinking,
    tools,
    cwd,
    name: item.continueSession ? undefined : item.description,
    sessionId: sessionId || undefined,
    resumeSession: resumeSession || undefined,
    timeoutMs,
    maxTurns,
    stallTimeoutMs,
  };
}

export function buildPiArgs(cfg: PiRunConfig): string[] {
  const args = ["--mode", "rpc"];
  if (cfg.name) args.push("--name", cfg.name);
  // Defense in depth for the argv boundary (audit BYTE-4 #18): normalizeTask
  // already gates the tool input; this guards any other caller.
  if (cfg.resumeSession) {
    if (!SESSION_ID_PATTERN.test(cfg.resumeSession)) {
      throw new Error("Invalid resume session id: refusing to pass it to the child process.");
    }
    args.push("--session", cfg.resumeSessionFile ?? cfg.resumeSession);
  } else if (cfg.sessionId) {
    if (!SESSION_ID_PATTERN.test(cfg.sessionId)) {
      throw new Error("Invalid session id: refusing to pass it to the child process.");
    }
    args.push("--session-id", cfg.sessionId);
  }

  if (cfg.model) {
    // A thinking level is a real level, "off" included: appending it is what makes
    // inheritance faithful when the parent session sits at off. pi clamps the
    // requested level to the child model's supported set.
    args.push(
      "--model",
      cfg.thinking && !cfg.model.includes(":")
        ? `${cfg.model}:${cfg.thinking}`
        : cfg.model,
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

// ── Event parsing ─────────────────────────────────────────────────────

export function parseJsonEvent(line: string): JsonObject | null {
  const t = line.trim();
  if (!t) return null;
  const i = t.indexOf("{");
  if (i < 0) return null;
  try {
    const p = JSON.parse(t.slice(i));
    return isObj(p) ? p : null;
  } catch {
    return null;
  }
}

export function applyEvent(r: RunState, evt: JsonObject): boolean {
  const type = typeof evt.type === "string" ? evt.type : "";
  if (!type) return false;
  if (type === "agent_start" || type === "turn_start") {
    r.status = "running";
    r.startedAt ??= Date.now();
    return true;
  }
  if (type === "message_update") {
    const ae = isObj(evt.assistantMessageEvent)
      ? evt.assistantMessageEvent
      : null;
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
    r.errorMessage = str(msg.errorMessage) ??
      (msg.stopReason === "error" || msg.stopReason === "aborted" ? `Assistant ${msg.stopReason}` : undefined);
    return true;
  }
  if (type === "tool_execution_start") {
    const id =
      typeof evt.toolCallId === "string"
        ? evt.toolCallId
        : `t_${Date.now()}_${++toolCallCounter}`;
    const name = typeof evt.toolName === "string" ? evt.toolName : "tool";
    const args = summarizeToolArgs(name, evt.args);
    const existing = r.tools.findIndex((t) => t.id === id);
    if (existing >= 0) {
      r.tools[existing] = { ...r.tools[existing]!, args, status: "running" };
    } else {
      r.tools.push({
        id,
        name,
        args,
        status: "running",
        startedAt: Date.now(),
      });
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

function deliverFinalResult(r: RunState, fallback: string): string {
  const output = finalize(r, fallback);
  if (r.finalText.length < RESULT_FILE_CHAR_THRESHOLD) return output;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "pi-subagent-result-"));
    chmodSync(dir, 0o700);
    const file = join(dir, "result.md");
    writeFileSync(file, output, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    return `Complete subagent report (${output.length} characters): ${file}\nRead this file for the complete, untruncated result.`;
  } catch (error) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    throw new Error("Could not write complete subagent result file: " + (error instanceof Error ? error.message : String(error)));
  }
}



/**
 * Environment for a child pi process: the parent's environment, plus the user's
 * `subagent.env` pass-through. `PI_SUBAGENT_CHILD` is applied last on purpose —
 * it is this extension's recursion guard and must not be overridable from
 * settings, or a child would load this extension again and recurse.
 */
export function buildChildEnv(cfg?: PiRunConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...cfg?.env,
    PI_SUBAGENT_CHILD: "1",
  };
}

// ── Orphan reaper (SIGKILL/crash) ─────────────────────────────────────
export const SUBAGENT_ORPHAN_DIR = join(tmpdir(), "pi-subagent");
/** Run directory names: `run-<owner pid>-<6 random characters>` (mkdtemp). */
const ORPHAN_RUN_DIR_PATTERN = /^run-([1-9][0-9]{0,9})-[A-Za-z0-9]{6}$/;
const SHUTDOWN_WAIT_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

interface SubagentJournal {
  sessionId: string;
  sessionFile?: string;
  ownerPid: number;
  childPid: number;
  journalPath: string;
  startedAt: number;
  ownerStartMs?: number;
  childStartMs?: number;
}

function ensureSubagentOrphanDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

function subagentAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
  }
}


function writeSubagentJournal(sessionId: string, childPid: number, sessionFile?: string): SubagentJournal | undefined {
  try {
    if (!ensureSubagentOrphanDir(SUBAGENT_ORPHAN_DIR)) return undefined;
    const id = `sub_${randomBytes(6).toString("hex")}`;
    const journalPath = join(SUBAGENT_ORPHAN_DIR, `${id}.journal.json`);
    const startedAt = Date.now();
    const ownerStartMs = approximateProcessStartMs();
    const childStartMs = Date.now();
    writeFileSync(
      journalPath,
      JSON.stringify({ sessionId, sessionFile, ownerPid: process.pid, childPid, startedAt, ownerStartMs, childStartMs }),
      { flag: "wx", mode: 0o600 },
    );
    return { sessionId, sessionFile, ownerPid: process.pid, childPid, journalPath, startedAt, ownerStartMs, childStartMs };
  } catch {
    return undefined;
  }
}

function cleanupSubagentJournal(journal: Pick<SubagentJournal, "journalPath">): void {
  try { rmSync(journal.journalPath, { force: true }); }
  catch {}
}

const reapersKey = Symbol.for("pi-subagent.orphan-reapers");
const reaperGlobals = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>;
const reapers = reaperGlobals[reapersKey] ??= new Map<string, Promise<void>>();

export function reapSubagentOrphans(
  orphanDir = SUBAGENT_ORPHAN_DIR,
  options: { scanRunDirs?: boolean } = {},
): Promise<void> {
  const dir = resolve(orphanDir);
  const scanRunDirs = options.scanRunDirs !== false;
  let active = reapers.get(dir);
  if (!active) {
    active = scanSubagentOrphans(dir, scanRunDirs).finally(() => reapers.delete(dir));
    reapers.set(dir, active);
  }
  return active;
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
    agentDir: getAgentDir(),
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
    if (sidecar.agentDir && sidecar.agentDir !== getAgentDir()) continue;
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

const finalizedRunDirs = new Set<string>();

async function scanSubagentOrphans(orphanDir: string, scanRunDirs = true): Promise<void> {
  if (!ensureSubagentOrphanDir(orphanDir)) return;
  let names: string[];
  try {
    names = readdirSync(orphanDir);
  } catch {
    return;
  }
  const terminated = new Set<number>();
  const matchesStart = createProcessStartMatcher();
  for (const name of names) {
    const runOwner = ORPHAN_RUN_DIR_PATTERN.exec(name);
    if (runOwner) {
      if (!scanRunDirs) continue;
      const path = join(orphanDir, name);
      const cacheKey = `${orphanDir}:${name}`;
      if (finalizedRunDirs.has(cacheKey)) continue;
      try {
        if (subagentAlive(Number(runOwner[1])) !== false) continue;
        const info = statSync(path);
        if (!info.isDirectory()) continue;
        // The owner is gone: a host polling status.json would show the run as running forever
        // (ADR 0002). Settle it as an interrupted, partial failure now; the directory itself is
        // still retention-managed and deleted after a week.
        finalizeInterruptedRun(path);
        finalizedRunDirs.add(cacheKey);
        if (Date.now() - info.mtimeMs > 7 * 24 * 60 * 60 * 1000) {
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
      const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as Partial<SubagentJournal>;
      if (typeof parsed.sessionId !== "string" || !SESSION_ID_PATTERN.test(parsed.sessionId)) continue;
      if (parsed.sessionFile !== undefined && (typeof parsed.sessionFile !== "string" || !isAbsolute(parsed.sessionFile) || !basename(parsed.sessionFile).endsWith(`_${parsed.sessionId}.jsonl`))) continue;
      if (typeof parsed.ownerPid !== "number" || !Number.isSafeInteger(parsed.ownerPid) || parsed.ownerPid <= 0) continue;
      if (typeof parsed.childPid !== "number" || !Number.isSafeInteger(parsed.childPid) || parsed.childPid <= 0) continue;
      if (typeof parsed.startedAt !== "number" || !Number.isFinite(parsed.startedAt) || parsed.startedAt <= 0) continue;
      const journal: SubagentJournal = {
        sessionId: parsed.sessionId,
        sessionFile: parsed.sessionFile,
        ownerPid: parsed.ownerPid,
        childPid: parsed.childPid,
        journalPath,
        startedAt: parsed.startedAt,
        ownerStartMs: typeof parsed.ownerStartMs === "number" && Number.isFinite(parsed.ownerStartMs) ? parsed.ownerStartMs : undefined,
        childStartMs: typeof parsed.childStartMs === "number" && Number.isFinite(parsed.childStartMs) ? parsed.childStartMs : undefined,
      };
      if (subagentAlive(journal.ownerPid) !== false) {
        // The owner pid is still alive: it is either the original owner or PID reuse. Without
        // a recorded start time we cannot tell, so keep the conservative skip.
        if (journal.ownerStartMs === undefined) continue;
        const sameOwner = await matchesStart(journal.ownerPid, journal.ownerStartMs);
        if (sameOwner !== false) continue;
      }
      if (terminated.has(journal.childPid)) continue;
      let childAlive = subagentAlive(journal.childPid);
      if (childAlive === undefined) continue;
      if (childAlive === true && journal.childStartMs !== undefined) {
        const sameChild = await matchesStart(journal.childPid, journal.childStartMs);
        // undefined = platform cannot report identity: fall back to liveness so a real orphan is
        // not skipped forever; false = pid reuse, do not kill the unrelated process.
        if (sameChild === false) childAlive = false;
      }
      // The child's own Background Tasks were spawned detached into separate process groups,
      // so killing the child's group does not reach them. Stop them first, whether the child
      // is still alive or already gone. Keep the subagent journal while any background kill is
      // unconfirmed so the next reaper pass retries the cascade.
      const background = await killBackgroundTasksOwnedBy(journal.childPid, { ownerStartMs: journal.childStartMs });
      if (childAlive === false) {
        if (background.pending === 0) cleanupSubagentJournal(journal);
        continue;
      }
      if (await killProcessTree(journal.childPid)) {
        terminated.add(journal.childPid);
        if (background.pending === 0) cleanupSubagentJournal(journal);
      }
    } catch {}
  }
}

// ── Subprocess runner ─────────────────────────────────────────────────
export type SteerDisposition = "delivered" | "queued" | "handled";

function formatSteerReceipt(taskId: string, disposition: SteerDisposition): string {
  if (disposition === "delivered") return `Delivered steering to ${taskId}.`;
  if (disposition === "handled") return `Steering handled by ${taskId}.`;
  return `Steering queued for ${taskId}; delivery was not observed within 3 seconds. The model may not have consumed it yet.`;
}

export interface SubagentRunControl {
  steer(message: string): Promise<SteerDisposition>;
}

const STEER_ACK_TIMEOUT_MS = 3_000;
const STEER_COMMAND_TIMEOUT_MS = 3_000;

export function runPi(
  cwd: string,
  prompt: string,
  cfg: PiRunConfig,
  state: RunState,
  emit: (force?: boolean) => void,
  signal?: AbortSignal,
  onControl?: (control: SubagentRunControl) => void,
): Promise<{ output: string; failed: boolean; limit?: RunLimit }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      state.status = "cancelled";
      state.errorMessage = "cancelled";
      state.finishedAt = Date.now();
      emit();
      resolve({ output: "cancelled", failed: true });
      return;
    }
    const inv = resolvePiCli();
    const childEnv = buildChildEnv(cfg);
    const targetCwd = cfg.cwd || cwd;
    state.cwd = targetCwd;
    const isWin = process.platform === "win32";
    const cli = spawn(inv.command, [...inv.args, ...buildPiArgs(cfg)], {
      cwd: targetCwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: !isWin,
    });
    const journal = cli.pid === undefined ? undefined : writeSubagentJournal(state.sessionId, cli.pid, cfg.resumeSessionFile);
    if (cli.pid !== undefined) activeSubagentChildren.set(cli.pid, journal?.childStartMs);
    const unregisterChild = () => {
      if (cli.pid !== undefined) activeSubagentChildren.delete(cli.pid);
    };
    const cleanupJournal = () => {
      if (journal) cleanupSubagentJournal(journal);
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
    let killTimer: ReturnType<typeof setTimeout> | null = null;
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
          const next = await killBackgroundTasksOwnedBy(pid, { ownerStartMs: journal?.childStartMs });
          return { killed: previous.killed + next.killed, pending: next.pending };
        } catch {
          return { killed: previous.killed, pending: previous.pending };
        }
      });
      return backgroundCleanup;
    };
    let backgroundRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let backgroundRetryAttempt = 0;
    const retryChildBackgroundTasks = () => {
      if (backgroundRetryTimer) return;
      const delay = Math.min(5000, 200 * 2 ** Math.min(backgroundRetryAttempt, 4));
      backgroundRetryAttempt += 1;
      backgroundRetryTimer = setTimeout(() => {
        backgroundRetryTimer = null;
        void stopChildBackgroundTasks().then((result) => {
          if (result.pending === 0) cleanupJournal();
          else retryChildBackgroundTasks();
        });
      }, delay);
      backgroundRetryTimer.unref?.();
    };
    const pendingCommands = new Map<string, {
      resolve: (event: JsonObject) => void;
      reject: (error: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }>();
    let activeSteer: {
      wireMessage: string;
      accepted: boolean;
      delivered: boolean;
      finished: boolean;
      resolve: (disposition: SteerDisposition) => void;
      reject: (error: Error) => void;
      ackTimer?: ReturnType<typeof setTimeout>;
    } | undefined;
    let steerChain: Promise<void> = Promise.resolve();

    const timeoutMs = cfg.timeoutMs;
    const maxTurns = cfg.maxTurns;

    const childDead = () => cli.exitCode !== null || cli.signalCode !== null;
    const treeAlive = () => {
      if (cli.pid === undefined) return false;
      if (isWin) return !childDead();
      try { process.kill(-cli.pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    };
    const killFallback = (why: string): void => {
      try {
        if (cli.kill("SIGKILL")) return;
        state.stderrTail = appendTail(
          state.stderrTail,
          `\n[subagent] kill fallback failed (${why}): cli.kill returned false\n`,
          MAX_TAIL,
        );
      } catch (e) {
        state.stderrTail = appendTail(
          state.stderrTail,
          `\n[subagent] kill fallback failed (${why}): ${e instanceof Error ? e.message : String(e)}\n`,
          MAX_TAIL,
        );
      }
      emit();
    };
    const killTree = (sig: "SIGTERM" | "SIGKILL" = "SIGTERM"): void => {
      const pid = cli.pid;
      if (pid === undefined || (isWin && childDead())) return;
      try {
        if (isWin) {
          spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          }).on("error", (e) => killFallback(`taskkill: ${e.message}`))
            .on("close", (code) => {
              if (code !== 0 && !childDead()) killFallback(`taskkill exited ${code ?? "?"}`);
            });
        } else {
          try {
            process.kill(-pid, sig);
          } catch {
            if (!childDead()) killFallback(`process.kill(-pid, ${sig})`);
          }
        }
      } catch {
        killFallback("killTree");
      }
    };

    const killSequence = (): void => {
      killTree("SIGTERM");
      const escalate = () => {
        killTimer = setTimeout(() => {
          killTimer = null;
          if (!aborted || settled) return;
          if (!treeAlive()) return;
          killTree("SIGKILL");
          if (treeAlive()) escalate();
        }, ABORT_KILL_GRACE_MS);
        killTimer?.unref?.();
      };
      escalate();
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

    const sendCommand = (command: JsonObject, timeoutMs?: number): Promise<JsonObject> => {
      if (stdinClosed || aborted || childDead()) {
        return Promise.reject(new Error("Subagent is no longer accepting RPC commands."));
      }
      const id = String(command.id ?? "");
      return new Promise((resolveCommand, rejectCommand) => {
        const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
          pendingCommands.delete(id);
          rejectCommand(new Error(`Timed out waiting for Pi to accept ${String(command.type)} command.`));
        }, timeoutMs);
        timer?.unref?.();
        pendingCommands.set(id, { resolve: resolveCommand, reject: rejectCommand, timer });
        try {
          cli.stdin?.write(`${JSON.stringify(command)}\n`, "utf8", (error) => {
            if (!error) return;
            const pending = pendingCommands.get(id);
            if (!pending) return;
            pendingCommands.delete(id);
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(error);
          });
          if (!cli.stdin) throw new Error("Pi stdin is unavailable.");
        } catch (error) {
          const pending = pendingCommands.get(id);
          pendingCommands.delete(id);
          if (pending?.timer) clearTimeout(pending.timer);
          rejectCommand(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };

    const steerNow = async (message: string): Promise<SteerDisposition> => {
      if (agentSettledSeen || aborted || stdinClosed || childDead()) {
        throw new Error("Subagent is no longer running; send a Continuation Message with subagent_steer instead.");
      }
      const id = `steer-${++commandCounter}`;
      // Pi's user message_end has no command id. A unique wire marker prevents a
      // late delivery from acknowledging a later steer with identical text.
      const wireMessage = `[subagent-steer:${id}]\n${message}`;
      const dispositionPromise = new Promise<SteerDisposition>((resolveSteer, rejectSteer) => {
        activeSteer = { wireMessage, accepted: false, delivered: false, finished: false, resolve: resolveSteer, reject: rejectSteer };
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
      steerChain = result.then(() => undefined, () => undefined);
      return result;
    };

    const onAbort = () => abort();
    const done = (v: { output: string; failed: boolean; limit?: RunLimit }) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (closeGraceTimer) { clearTimeout(closeGraceTimer); closeGraceTimer = null; }
      disarmStall();
      signal?.removeEventListener("abort", onAbort);
      emit();
      resolve(v);
    };

    const fallbackOutput = () => {
      if (assistantMessageSeen) return state.finalText;
      const raw = stdoutTail || state.stderrTail;
      return raw.length > MAX_FALLBACK_OUTPUT_CHARS
        ? `[truncated output]\n${raw.slice(-MAX_FALLBACK_OUTPUT_CHARS)}`
        : raw;
    };

    // A budget limit is a resumable failure (ADR 0002): the partial output is kept and the
    // parent continues the same child session with a Continuation Message (subagent_steer).
    const limitResult = (reason: LimitReason): {
      output: string;
      failed: boolean;
      limit: RunLimit;
    } => {
      const elapsedMs = Math.max(
        0,
        (state.finishedAt ?? Date.now()) - (state.startedAt ?? 0),
      );
      const text =
        reason === "timeout"
          ? `timed out after ${fmtDur(elapsedMs)} (limit: ${timeoutMs === undefined ? "unset" : fmtDur(timeoutMs)}, turns: ${state.usage.turns})`
          : reason === "stall"
            ? `stalled: no progress for ${fmtDur(stallTimeoutMs)} (turns: ${state.usage.turns})`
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
      killSequence();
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

    const startedAt = Date.now();
    if (timeoutMs !== undefined) {
      // After agent_settled the outcome is decided; a lingering process is just killed.
      timeoutTimer = setTimeout(() => (agentSettledSeen ? killSequence() : abort("timeout")), timeoutMs);
      timeoutTimer?.unref?.();
    }
    armStall();

    signal?.addEventListener("abort", onAbort, { once: true });
    state.status = "running";
    state.startedAt = startedAt;
    emit();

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
          pendingCommands.delete(id);
          if (pending.timer) clearTimeout(pending.timer);
          pending.resolve(evt);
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
        // The child settled: no further progress is expected, so silence is not a stall.
        disarmStall();
        failSteer(new Error("Subagent settled before Pi acknowledged the steering message; send a Continuation Message with subagent_steer instead."));
        closeStdin();
      }
      if (evt.type === "message_end" && isObj(evt.message)) {
        if (evt.message.role === "user" && activeSteer && extractText(evt.message.content) === activeSteer.wireMessage) {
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
      state.stderrTail = appendTail(
        state.stderrTail,
        stderrDecoder.write(d),
        MAX_TAIL,
      );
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
      state.errorMessage = e instanceof Error ? e.message : String(e);
      state.finishedAt = Date.now();
      done({ output: finalizeError(state, state.errorMessage), failed: true });
    });

    const finishOnClose = (code: number | null) => {
      if (closeHandled) return;
      closeHandled = true;
      unregisterChild();
      if (closeGraceTimer) { clearTimeout(closeGraceTimer); closeGraceTimer = null; }
      if (aborted && !isWin) killTree("SIGKILL");
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      stdinClosed = true;
      // Even a settled run can have left detached Background Tasks behind if the child exited
      // abruptly. Wait for their cleanup before reporting settlement so session shutdown drains
      // them instead of resolving first and exiting. If a kill is still unconfirmed, keep the
      // journal and retry on an unref timer so the task is not forgotten.
      void stopChildBackgroundTasks().then((background) => {
        if (background.pending === 0) cleanupJournal();
        else retryChildBackgroundTasks();
        const closeError = new Error(`Subagent Pi process exited before completing the RPC command (exit ${code ?? "?"}).`);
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
            output = deliverFinalResult(state, fallbackOutput());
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
          try { stream?.destroy(); } catch {}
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
}

export function buildSubagentPrompt(task: string, agentDef: AgentConfig): string {
  if (agentDef.systemPrompt) {
    return `${agentDef.systemPrompt}\n\n---\n## Assigned Task\n${task}`;
  }
  return task;
}

function resolveChildAgentDir(cwd: string): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  return resolve(cwd, (agentDir || join(homedir(), ".pi", "agent")).replace(/^~(?=$|[/\\])/, () => homedir()));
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
  if (!ensureSubagentOrphanDir(dir)) throw new Error("Cannot create private subagent session state: " + dir);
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
// continuation (audit BYTE-4 #18). Agents get a sanitizer; continueSession/id get this gate.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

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
  const run = task.progress?.runs[0];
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
  return ["Retention-managed async directory: " + task.asyncRun.dir, ...(file && !/[\r\n]/.test(file) && file.length < EXIT_BATCH_CHAR_LIMIT / 2 ? ["Session file: " + file] : [])].join("\n") + "\n";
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
  const run = task.progress?.runs[0];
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
  const run = task.progress?.runs[0];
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
  const run = task.progress?.runs[0];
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

export { runningBackgroundWork, type BackgroundWorkItem };

registerBackgroundWork("subagent", (sessionId) =>
  subagentManager
    .list(sessionId)
    .filter((task) => task.status === "running")
    .map((task) => ({
      kind: "subagent",
      id: task.sessionId ?? task.progress?.runs[0]?.sessionId ?? task.id,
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

export async function runSubagent(
  cwd: string,
  input: SubagentInput,
  signal?: AbortSignal,
  onUpdate?: (r: PiToolResult) => void,
  inheritedThinking?: string,
  inheritedModel?: string,
  inheritCodemode?: boolean,
  projectTrusted: boolean = true,
  resumeSessionFile?: string,
  onControl?: (control: SubagentRunControl) => void,
): Promise<{
  output: string;
  details: ProgressDetails;
  failed: boolean;
  limit?: RunLimit;
}> {
  const item = normalizeTask(input);
  if (item.cwd) item.cwd = resolve(cwd, item.cwd);

  const startedAt = Date.now();
  const details: ProgressDetails = {
    kind: "subagent-progress",
    agent: item.agent || "subagent",
    startedAt,
    updatedAt: startedAt,
    final: false,
    runs: [],
  };

  let lastEmit = 0;
  let closed = false;

  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < THROTTLE_MS) return;
    lastEmit = now;
    details.updatedAt = now;
    if (!closed && onUpdate) {
      onUpdate({
        content: [{ type: "text", text: "subagent running" }],
        details: cloneProgress(details),
      });
    }
  };

  const finish = (output: string, failed: boolean, limit?: RunLimit) => {
    closed = true;
    details.final = true;
    details.updatedAt = Date.now();
    return { output, details: cloneProgress(details), failed, limit };
  };

  try {
    const role = item.agent ?? "subagent";
    const sessionId =
      item.continueSession || item.id || `sub_${randomBytes(6).toString("hex")}`;
    const agentCfg = resolveAgentRole(cwd, item.agent, projectTrusted);
    const runCfg = resolveRunCfg(
      { ...item, id: sessionId },
      agentCfg,
      inheritedThinking,
      inheritedModel,
      inheritCodemode,
    );
    runCfg.resumeSessionFile = resumeSessionFile;
    const run = newRun(role, role, item.task, sessionId);
    applyRunConfig(run, runCfg);
    run.cwd = runCfg.cwd || cwd;
    run.agentDir = resolveChildAgentDir(run.cwd);
    details.runs.push(run);
    emit(true);

    // opencode marks a fresh child as spawned by another session; a resumed
    // session already knows the relationship from its own history.
    const prompt = item.continueSession
      ? buildSubagentPrompt(item.task, agentCfg)
      : ["You are a subagent spawned by another session.", buildSubagentPrompt(item.task, agentCfg)].join("\n\n");
    const result = await runPi(cwd, prompt, runCfg, run, emit, signal, onControl);
    return finish(result.output, result.failed, result.limit);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const r = activeRun(details);
    if (r) {
      r.status = "failed";
      r.errorMessage = message;
      r.finishedAt = Date.now();
    }
    return finish(message, true);
  }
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

  let currentSessionId: string | null = null;
  let activeUi: PiExtensionContext["ui"] | undefined;
  let statusTicker: ReturnType<typeof setInterval> | undefined;
  let agentBusy = false;

  const updateStatus = () => {
    if (!currentSessionId) return;
    const text = formatSubagentStatus(subagentManager.list(currentSessionId));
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
    if (sid) currentSessionId = sid;
  };
  const pendingKey = Symbol.for("@bytetrue/pi-subagent.pending-exits");
  const pendingStore = globalThis as unknown as Record<symbol, { tasks: BackgroundSubagentTask[]; legacyAdopted?: boolean } | undefined>;
  const pendingState = (pendingStore[pendingKey] ??= { tasks: [] });
  const pendingExits = pendingState.tasks;
  const enqueueExit = (task: BackgroundSubagentTask) => {
    const index = pendingExits.findIndex((pending) => pending.id === task.id && pending.parentSessionId === task.parentSessionId);
    if (index >= 0) pendingExits[index] = task;
    else pendingExits.push(task);
    try {
      const completion = completionEntries([task])[0]!;
      completion.message.details = summaryDetails(task);
      delivery.persist(task.parentSessionId, completion);
    } catch (error) {
      console.warn(`Could not persist subagent completion ${task.id}: ${error}`);
    }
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

  type CompletionMessage = { content: string; tasks: BackgroundSubagentTask[]; summarized: boolean };
  const summaryDetails = (task: BackgroundSubagentTask) =>
    toSummaryDetails(task);
  // A grouped notice keeps the host's "completed" wording (the group has settled); runs that
  // stopped at a budget limit are counted as failed in the header and spelled out per task below.
  const batchHeader = (batch: BackgroundSubagentTask[], suffix: string): string => {
    const failed = batch.filter((task) => task.status === "failed").length;
    return `${batch.length} background subagent tasks completed${failed > 0 ? `, ${failed} failed` : ""}${suffix}:`;
  };
  const summarizeCompletionBatches = (batch: BackgroundSubagentTask[]): CompletionMessage[] => {
    const header = batchHeader(batch, " (full results omitted)");
    const limit = EXIT_BATCH_CHAR_LIMIT - (batch[0]?.asyncRun ? 100 : 0);
    const messages: CompletionMessage[] = [];
    let content = header;
    let tasks: BackgroundSubagentTask[] = [];
    for (const task of batch) {
      const state = task.limitReason ? limitedTaskStatus(task) : task.status === "succeeded" ? "completed" : task.status;
      const details = summaryDetails(task);
      const sessionFile = typeof details.sessionFile === "string" ? details.sessionFile : undefined;
      const sessionId = typeof details.sessionId === "string" ? details.sessionId : undefined;
      const cwd = typeof details.cwd === "string" ? details.cwd : undefined;
      const location = sessionFile ?? (sessionId && cwd ? `${sessionId} (cwd: ${cwd})` : sessionId ?? cwd ?? "unavailable");
      const pointer = asyncRunPointer(task);
      const line = pointer + oneLine(`- ${task.id} — ${state}; session log: ${location}`, limit - header.length - pointer.length - 1);
      if (tasks.length > 0 && content.length + line.length + 1 > limit) {
        messages.push({ content, tasks, summarized: true });
        content = header;
        tasks = [];
      }
      content += `\n${line}`;
      tasks.push(task);
    }
    if (tasks.length > 0) messages.push({ content, tasks, summarized: true });
    return messages;
  };
  const formatCompletionBatches = (batch: BackgroundSubagentTask[]): CompletionMessage[] => {
    if (batch.length === 0) return [];
    let full = batch.length === 1 ? "" : batchHeader(batch, "") + "\n\n";
    for (let index = 0; index < batch.length; index++) {
      const separator = batch.length > 1 && index > 0 ? "\n\n---\n\n" : "";
      const task = batch[index]!;
      const result = formatSubagentExitMessage(task);
      const formatted = asyncRunPointer(task) + result;
      if (full.length + separator.length + formatted.length > EXIT_BATCH_CHAR_LIMIT - 100) {
        return summarizeCompletionBatches(batch);
      }
      full += separator + formatted;
    }
    return [{ content: full, tasks: batch, summarized: false }];
  };

  const completionEntries = (batch: BackgroundSubagentTask[]): Completion[] => {
    const messages = formatCompletionBatches(batch);
    return messages.map((completion) => {
      const tasks = completion.tasks;
      const first = tasks[0]!;
      return {
        ids: tasks.map((task) => task.id),
        message: {
          customType: "subagent-notify",
          content: (first.asyncRun ? asyncRunNoticeHeader(first, tasks.length) + "\n" : "") + completion.content,
          display: true,
          details: completion.summarized
            ? tasks.length === 1 ? summaryDetails(tasks[0]!) : tasks.map(summaryDetails)
            : tasks.length === 1 ? toMessageDetails(tasks[0]!) : tasks.map(toMessageDetails),
        },
        delivered: () => {
          for (const task of tasks) {
            subagentManager.notificationDelivered?.(task.id);
            const index = pendingExits.findIndex((pending) => pending.id === task.id && pending.parentSessionId === task.parentSessionId);
            if (index >= 0) pendingExits.splice(index, 1);
          }
        },
      };
    });
  };
  const delivery = registerCompletionSource("subagent", {
    storageDir: join(getAgentDir(), "completion-notices"),
    sessionId: () => currentSessionId,
    send: (message, options) => {
      if (!pi.sendMessage) throw new Error("Completion delivery is unavailable");
      pi.sendMessage(message, options);
    },
    pending: (sessionId) => completionEntries(pendingExits.filter((task) => task.parentSessionId === sessionId)),
  });
  const flushPendingExits = (triggerTurn = true) => {
    try {
      delivery.flush(triggerTurn);
    } catch (error) {
      console.warn("Could not deliver subagent completions:", error);
    }
  };

  subagentManager.init(
    (task) => {
      enqueueExit(task);
      if (!currentSessionId || task.parentSessionId !== currentSessionId)
        return;
      if (!agentBusy) delivery.schedule();
    },
    (task) => {
      updateStatus();
      if (task) {
        publishAsyncRunStatus(task);
      }
    },
  );
  // shortcut: legacy records lack delivery state, so first upgrade may replay an old notice; exactly-once needs a host handoff API.
  if (!pendingState.legacyAdopted) {
    pendingState.legacyAdopted = true;
    for (const task of subagentManager.list()) {
      if (task.status !== "running" && task.notifyOnExit && task.notificationPending === undefined) enqueueExit(task);
    }
  }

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
      resolveAgentRole(cwd, item.agent, projectTrusted);

      const childSessionId = item.continueSession || item.id || `sub_${randomBytes(6).toString("hex")}`;
      const launchCwd = item.cwd ? resolve(cwd, item.cwd) : cwd;
      const taskId = `sub_${randomBytes(6).toString("hex")}`;

      // Isolation is a strict guarantee: a worktree that cannot be created fails
      // the call, and the child never runs unisolated (ADR 0005).
      const worktree = item.isolation === "worktree" ? await createWorktree(launchCwd, taskId) : undefined;
      if (worktree) worktreeRepos.add(launchCwd);
      const childCwd = worktree ? worktree.workPath : launchCwd;
      const runInput: SubagentInput = item.continueSession
        ? cleanInput
        : {
            ...cleanInput,
            id: childSessionId,
            ...(worktree && { cwd: childCwd, task: `${isolationNote(launchCwd, childCwd)}\n\n${item.task}` }),
          };

      syncContext(ctx);
      const sessionId =
        ctx?.sessionManager?.getSessionId?.() ?? currentSessionId ?? "default";
      if (item.continueSession && !ctx?.sessionManager?.getSessionId?.() && !currentSessionId) {
        throw new Error("Cannot verify resume ownership without a parent session id.");
      }
      const resumeFromCwd = continuationOf?.transcriptCwd;
      let lease: ReturnType<typeof acquireSubagentSession>;
      try {
        lease = acquireSubagentSession(childCwd, resolveChildAgentDir(childCwd), childSessionId, sessionId, Boolean(item.continueSession), resumeFromCwd);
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

      const onProgress = (r: PiToolResult) => {
        if (isObj(r.details) && r.details.kind === "subagent-progress") {
          subagentManager.setProgress(
            taskId,
            r.details as unknown as ProgressDetails,
          );
        }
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
        if (ensureSubagentOrphanDir(SUBAGENT_ORPHAN_DIR)) {
          const dir = mkdtempSync(join(SUBAGENT_ORPHAN_DIR, `run-${process.pid}-`));
          if (/[\r\n]/.test(dir)) rmSync(dir, { recursive: true });
          else {
            record.asyncRun = { dir };
            writeContinuationRecord(dir, record);
          }
        }
      } catch {}
      subagentManager.register(record);

      const execution = runSubagent(
        cwd,
        runInput,
        controller.signal,
        onProgress,
        inheritedThinking,
        inheritedModel,
        isCodemodeActive(pi),
        projectTrusted,
        lease.sessionFile,
        (control) => { record.control = control; },
      )
        .then(async (res) => {
          const cleanup = await settleWorktree();
          subagentManager.complete(
            taskId,
            cleanup ? `${res.output}\n\n${describeWorktreeOutcome(cleanup)}` : res.output,
            res.failed,
            controller.signal.aborted,
            res.limit,
            res.details,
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
      ctx?.sessionManager?.getSessionId?.() ?? currentSessionId ?? "default";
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

  pi.on?.("agent_start", () => {
    delivery.cancel();
    agentBusy = true;
  });

  // A goal loop keeps `agentBusy` true across continuations and only settles
  // when the whole loop stops. Flush at each turn boundary so a child result
  // reaches the next continuation instead of waiting for the goal to end.
  pi.on?.("turn_end", () => {
    flushPendingExits();
  });

  pi.on?.("agent_settled", () => {
    agentBusy = false;
    flushPendingExits();
  });

  // Only the owning session hands off an interrupted run. Once persisted, retries belong
  // to completion delivery, even if the next process opens a different session first.
  const reportInterruptions = (sessionId: string) => {
    for (const task of interruptedTasks(sessionId, SUBAGENT_ORPHAN_DIR)) {
      try {
        delivery.persist(sessionId, { ...completionEntries([task])[0]!, retainReceipt: true });
      } catch (error) {
        console.warn(`Could not persist interrupted task ${task.id}: ${error}`);
      }
    }
  };

  let recoveredOrphans = false;
  pi.on?.("session_start", async (_event, ctx) => {
    agentBusy = false;
    trackSessionModel(ctx?.model);
    syncContext(ctx);
    const sessionId = currentSessionId ?? "default";
    currentSessionId = sessionId;
    for (const task of subagentManager.list(sessionId)) {
      if (task.notificationPending) enqueueExit(task);
    }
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
        const paths = leftovers.map(item => item.path).join("\n  ");
        console.warn(`Found ${leftovers.length} isolated worktree director${leftovers.length === 1 ? "y" : "ies"}. Check for unsaved work before deleting (daily reminder):\n  ${paths}`);
      }
    }
    reportInterruptions(sessionId);
    if (!agentBusy && currentSessionId === sessionId) delivery.schedule();
  });

  pi.on?.("session_switch", (_event, ctx) => {
    syncContext(ctx);
    updateStatus();
    if (currentSessionId) reportInterruptions(currentSessionId);
    if (!agentBusy) delivery.schedule();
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

  pi.on?.("session_shutdown", async (event, ctx) => {
    delivery.cancel();
    // Entries of worktrees whose directory is gone are stale; a worktree still on disk is untouched.
    for (const repo of worktreeRepos) await pruneWorktrees(repo);
    const reason = isObj(event) ? str(event.reason) : null;
    // /reload keeps tasks alive (global Map) and re-runs session_start, but the
    // old closure's teardown still applies: pending exit notifications must
    // flush here and the status ticker must stop, or every reload drops the
    // completed-task notifications and leaves a second ticker running
    // (audit BYTE-4 #17).
    if (reason === "reload") {
      flushPendingExits();
      if (statusTicker) {
        clearInterval(statusTicker);
        statusTicker = undefined;
      }
      activeUi = undefined;
      currentSessionId = null;
      return;
    }

    const sessionId =
      ctx?.sessionManager?.getSessionId?.() ?? currentSessionId ?? "default";
    (ctx?.ui ?? activeUi)?.setStatus?.("subagent", undefined);
    if (statusTicker) {
      clearInterval(statusTicker);
      statusTicker = undefined;
    }
    activeUi = undefined;
    agentBusy = true;
    await subagentManager.clearSession(sessionId, () => flushPendingExits(false));
    if (currentSessionId === sessionId) currentSessionId = null;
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

  const logs = (task.progress?.runs ?? [])
    .map((run) => {
      const path = sessionLogPath(run);
      return path ? `- ${run.agent}: ${path}` : undefined;
    })
    .filter((line): line is string => Boolean(line));
  if (logs.length > 0) {
    body.push(
      `Session log${logs.length > 1 ? "s" : ""} (full model behaviour history):\n${logs.join("\n")}`,
    );
  }

  const sessionId =
    task.sessionId ?? task.progress?.runs.at(-1)?.sessionId ?? task.id;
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
