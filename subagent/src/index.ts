import { execFile, execFileSync } from "node:child_process";
import { chmodSync, closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { homedir, tmpdir } from "node:os";
import {
  loadSubagentSettings,
  listDiscoveredAgentNames,
  isValidAgentName,
  parsePositiveInt,
  type SubagentSettings,
} from "./settings.js";
import { runSubagentCommand } from "./command.js";
import {
  BUILTIN_AGENTS_DIR,
  listBuiltinAgentNames,
  type AgentConfig,
} from "./builtin-agents.js";
import { getAgentDir, getPackageDir, type ExtensionAPI, type ExtensionCommandContext, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { registerCompletionSource, type Completion } from "../../shared/completion-delivery.js";

export { BUILTIN_AGENTS_DIR, listBuiltinAgentNames, type AgentConfig };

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
  resume?: string;
  id?: string;
  timeoutMs?: number;
  maxTurns?: number;
}

/** Normalized task: agent and description are guaranteed by normalizeTask. */
export interface SubagentTaskItem {
  task: string;
  description: string;
  agent: string;
  tools?: string[];
  cwd?: string;
  resume?: string;
  id?: string;
  timeoutMs?: number;
  maxTurns?: number;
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
  /** Extra environment variables for the child process (settings `subagent.env`). */
  env?: Record<string, string>;
}

// ── Lazy-load pi-tui with safe string truncation fallback ──────────────
const require = createRequire(import.meta.url);
let _piTui: {
  visibleWidth?: (s: string) => number;
  truncateToWidth?: (s: string, w: number, ellipsis?: string) => string;
} | null = null;

function getPiTui() {
  if (!_piTui) {
    try {
      _piTui = require("@earendil-works/pi-tui");
    } catch {
      _piTui = {};
    }
  }
  return _piTui;
}

function trunc(s: string, w: number) {
  const t = getPiTui();
  return t && t.truncateToWidth
    ? t.truncateToWidth(s, w, "…")
    : s.length <= w
      ? s
      : w > 1
        ? s.slice(0, w - 1) + "…"
        : s.slice(0, w);
}

// ── Constants ─────────────────────────────────────────────────────────
const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_STDERR = 1024 * 1024;
const MAX_TAIL = 256 * 1024;
const MAX_LINE_BUFFER = 1024 * 1024;
const MAX_TOOL_ARG_CHARS = 2048;
const MAX_TOOLS = 256;
const ABORT_KILL_GRACE_MS = 1500;
const THROTTLE_MS = 300;
const MAX_FALLBACK_OUTPUT_CHARS = 8192;
export const DEFAULT_TIMEOUT_MS = 40 * 60 * 1000; // 40 minutes
export const DEFAULT_MAX_TURNS = 100; // 100 turns
const SETTLED_HISTORY_LIMIT = 100;
const EXIT_BATCH_CHAR_LIMIT = 50_000;
const RESULT_FILE_CHAR_THRESHOLD = 40_000;

/**
 * Package-level budget defaults, exported for the `/subagent` status lines.
 * Raised from 50 turns / 20 minutes because real adversarial reviews on this
 * machine measured 57–80 turns and up to 39 minutes, so the old default forced a
 * resume on almost every review. They stay a ceiling: there is no "unlimited".
 */
export function resolveBudgetDefaults(subagentSettings?: SubagentSettings): {
  maxTurns: number;
  timeoutMs: number;
} {
  return {
    maxTurns:
      parsePositiveInt(subagentSettings?.defaultMaxTurns) ?? DEFAULT_MAX_TURNS,
    timeoutMs:
      parsePositiveInt(subagentSettings?.defaultTimeoutMs) ?? DEFAULT_TIMEOUT_MS,
  };
}

// Timeout diagnostics: set PI_SUBAGENT_DEBUG=1 in the parent to trace timeout
// timer registration/firing on stderr — used to hunt timer-delivery bugs on
// Windows hosts (see ff 108). Never throws, never alters behavior.
const debugLog = (msg: string): void => {
  if (process.env.PI_SUBAGENT_DEBUG !== "1") return;
  try {
    process.stderr.write(`[subagent] ${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* stderr unavailable; diagnostics must never break a run */
  }
};
let toolCallCounter = 0;

// ── State types ───────────────────────────────────────────────────────
export type RunStatus =
  "pending" | "running" | "succeeded" | "failed" | "cancelled" | "paused";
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
  pauseReason?: "timeout" | "max_turns";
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

// ── Native card handle registry ───────────────────────────────────────
function totalUsage(d: ProgressDetails): Usage {
  const u: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    ctxTokens: 0,
    turns: 0,
  };
  for (const r of d.runs) {
    u.input += r.usage.input;
    u.output += r.usage.output;
    u.cacheRead += r.usage.cacheRead;
    u.cacheWrite += r.usage.cacheWrite;
    u.cost += r.usage.cost;
    u.ctxTokens = Math.max(u.ctxTokens, r.usage.ctxTokens);
    u.turns += r.usage.turns;
  }
  return u;
}

function activeRun(d: ProgressDetails): RunState | undefined {
  return d.runs.find((r) => r.status === "running") ?? d.runs.at(-1);
}

function toolArgs(t: ToolTrace): Record<string, unknown> {
  try {
    return JSON.parse(t.args) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function bashCommand(t: ToolTrace): string {
  const a = toolArgs(t);
  return String(a.command || "").toLowerCase();
}

function isSearchTool(t: ToolTrace): boolean {
  return (
    t.name === "read" ||
    t.name === "grep" ||
    t.name === "find" ||
    t.name === "web_search" ||
    t.name === "web_fetch"
  );
}

function isMutationTool(t: ToolTrace): boolean {
  return t.name === "edit" || t.name === "write";
}

function isValidationCommand(t: ToolTrace): boolean {
  const c = bashCommand(t);
  return /\b(test|typecheck|lint|build|gofmt|go test|npm test|pnpm test|vitest|jest|tsc|cargo test|cargo check)\b/.test(
    c,
  );
}

function isInspectionCommand(t: ToolTrace): boolean {
  const c = bashCommand(t);
  return /\b(rg|grep|find|git diff|git status|ls|tree|cat)\b/.test(c);
}

function thinkingIntent(text: string): string {
  const s = text.toLowerCase();
  if (/error|failed|failure|panic|exception|报错|失败|错误|异常/.test(s))
    return "Analyzing failure cause";
  if (/test|verify|check|typecheck|lint|验证|测试|检查/.test(s))
    return "Planning verification steps";
  if (/plan|approach|design|strategy|方案|计划|思路|设计/.test(s))
    return "Structuring execution approach";
  if (/implement|change|edit|modify|refactor|实现|修改|重构/.test(s))
    return "Reasoning through code changes";
  if (/inspect|search|locate|read|context|定位|搜索|阅读|上下文/.test(s))
    return "Locating relevant context";
  return "";
}

function behaviorSummary(r: RunState): string {
  if (r.status === "succeeded") return "Task completed successfully";
  if (r.status === "paused")
    return `Task paused (${r.pauseReason === "timeout" ? "timeout" : "max turns reached"})`;
  if (r.status === "failed") return "Task failed with error";
  if (r.status === "cancelled") return "Task was cancelled";

  const runningTool = r.tools.findLast((t) => t.status === "running");
  if (runningTool) {
    if (isMutationTool(runningTool)) return "Modifying files";
    if (runningTool.name === "bash" && isValidationCommand(runningTool))
      return "Running tests and checks";
    if (runningTool.name === "bash" && isInspectionCommand(runningTool))
      return "Inspecting project state";
    if (isSearchTool(runningTool)) return "Searching codebase & references";
    if (runningTool.name === "bash") return "Executing shell command";
    return `Using tool ${runningTool.name}`;
  }

  const recent = r.tools.slice(-5);
  if (recent.some((t) => t.status === "failed"))
    return "Investigating tool failure";
  if (recent.some(isMutationTool)) return "Reviewing recent changes";
  if (recent.some((t) => t.name === "bash" && isValidationCommand(t)))
    return "Analyzing verification results";
  if (
    recent.length >= 2 &&
    recent.every(
      (t) => isSearchTool(t) || (t.name === "bash" && isInspectionCommand(t)),
    )
  )
    return "Mapping code structure";

  const intent = thinkingIntent(`${r.thinkingTail}\n${r.textTail}`);
  if (intent) return intent;
  if (!r.tools.length) return "Planning execution";
  return "Advancing task";
}

function progressState(d: ProgressDetails): string {
  const running = d.runs.filter((r) => r.status === "running").length;
  const failed = d.runs.some((r) => r.status === "failed");
  const paused = d.runs.some((r) => r.status === "paused");
  return failed
    ? "failed"
    : paused
      ? "paused"
      : d.final
        ? "completed"
        : running
          ? `${running} running`
          : "pending";
}

function progressDone(d: ProgressDetails): number {
  return d.runs.filter((r) => r.status !== "pending" && r.status !== "running")
    .length;
}

function summaryText(text: string): string {
  return `${text.trim().replace(/[。.!?…]+$/u, "")}...`;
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

function runElapsed(d: ProgressDetails, r: RunState): string {
  const start = r.startedAt ?? d.startedAt;
  const end =
    r.finishedAt ?? (r.status === "running" ? Date.now() : d.updatedAt);
  return fmtDur(Math.max(0, end - start));
}

function runHeader(d: ProgressDetails, r: RunState): string {
  const usage = fmtUsage(r.usage, modelLabel(r)) || fmtUsage(totalUsage(d));
  return `${r.agent} · ${progressDone(d)}/${d.runs.length} done · ${progressState(d)} · ${runElapsed(d, r)}${usage ? ` · ${usage}` : ""}`;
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
  const agentDir =
    run.agentDir ?? (process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"));
  const safe = `--${resolve(run.cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-")}--`;
  const dir = join(agentDir, "sessions", safe);
  const files = listSessionDir(dir);
  if (!files) return undefined;
  const suffix = `_${run.sessionId}.jsonl`;
  // Sessions are named `<timestamp>_<sessionId>.jsonl`; when several files share a
  // session id (should not happen — pi ids are unique — but the id may come from the
  // caller on resume), the newest timestamp wins rather than readdir order.
  let best: string | undefined;
  for (const file of files) {
    if (!file.endsWith(suffix)) continue;
    if (best === undefined || file > best) best = file;
  }
  return best ? join(dir, best) : undefined;
}

function renderRunBlock(
  lines: string[],
  d: ProgressDetails,
  run: RunState,
  w: number,
) {
  const step = run.step ? `step ${run.step} · ` : "";
  lines.push(trunc(`  - ${step}${runHeader(d, run)}`, w));
  const summary = behaviorSummary(run);
  if (summary) lines.push(trunc(`    › ${summaryText(summary)}`, w));
  for (const t of run.tools.slice(-8)) {
    lines.push(trunc(`    ${toolIcon(t.status)} ${toolBrief(t)}`, w));
  }
  if (run.errorMessage) {
    lines.push(trunc(`    ✗ ${oneLine(run.errorMessage, 120)}`, w));
  }
  // The full behaviour history is the child's session file. Show the path on its own line
  // (home abbreviated to ~); when even that overflows, split at the last "/" so the two
  // pieces are a directory and a file name rather than an arbitrary character cut.
  const log = sessionLogPath(run);
  if (log) {
    const shown = abbreviateHome(log);
    lines.push("    ⎘ session log:");
    if (shown.length <= w) lines.push(shown);
    else {
      const cut = shown.lastIndexOf("/") + 1;
      lines.push(shown.slice(0, cut), shown.slice(cut));
    }
  }
}

function abbreviateHome(p: string): string {
  const home = homedir();
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/**
 * Progress card for `/subagent → task → View Progress` (live view). Same shape as
 * the former inline chat card — latest 8 tool calls per run, lines cut to width —
 * plus the session log path holding the full history (issue 088).
 */
export function renderProgressCard(d: ProgressDetails, w: number): string[] {
  const r = activeRun(d);
  if (!r) return [];
  const spinner = ["◐", "◓", "◑", "◒"][Math.floor(Date.now() / 250) % 4]!;
  const icon = d.final
    ? d.runs.some((x) => x.status === "failed")
      ? "✗"
      : d.runs.some((x) => x.status === "paused")
        ? "⏸"
        : "✓"
    : spinner;
  const totalElapsed = fmtDur(
    (d.final ? d.updatedAt : Date.now()) - d.startedAt,
  );
  const lines: string[] = [`${icon} subagent · total ${totalElapsed}`];

  for (const run of d.runs) renderRunBlock(lines, d, run, w);
  return lines.map((l) => trunc(l, w));
}

function progressKey(d: ProgressDetails): string {
  return d.runs
    .map((r) => {
      const t = r.tools.at(-1);
      return [
        r.id,
        r.status,
        r.tools.length,
        t?.id ?? "",
        t?.status ?? "",
        r.usage.turns,
        r.usage.input,
        r.usage.output,
        r.usage.cacheRead,
        r.usage.cacheWrite,
        r.usage.ctxTokens,
        r.model ?? "",
        r.thinking ?? "",
        r.errorMessage ?? "",
      ].join("~");
    })
    .join("|");
}

// ── Utilities ─────────────────────────────────────────────────────────
function isObj(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function hash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}

function readText(p: string): string {
  try {
    return readFileSync(p, "utf-8");
  } catch {
    return "";
  }
}

function exists(p: string): boolean {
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

function toolIcon(s: ToolStatus): string {
  return s === "running" ? "•" : s === "succeeded" ? "✓" : "✗";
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
    prompt: trunc(prompt.replace(/\s+/g, " ").trim(), 120) || "(empty)",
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
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

function resolvePiPackageCli(pkgRoot: string): string | undefined {
  const pkgJsonPath = join(pkgRoot, "package.json");
  if (exists(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readText(pkgJsonPath));
      if (isObj(pkg)) {
        const binField = pkg.bin;
        const binRel =
          typeof binField === "string"
            ? str(binField)
            : isObj(binField)
              ? str(binField.pi) ?? str(Object.values(binField)[0])
              : null;
        if (binRel) {
          const binCli = resolve(pkgRoot, binRel);
          if (/\.[cm]?js$/i.test(binCli) && exists(binCli)) return binCli;
        }
      }
    } catch {
      // Fall back to standard dist paths below.
    }
  }
  for (const rel of [
    ["dist", "bundle", "cli.js"],
    ["dist", "cli.js"],
  ] as const) {
    const candidate = join(pkgRoot, ...rel);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

function findPiPackageRoot(entryPath: string): string | undefined {
  let dir = dirname(entryPath);
  for (;;) {
    const pkgJsonPath = join(dir, "package.json");
    if (exists(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readText(pkgJsonPath));
        if (isObj(pkg) && pkg.name === PI_PACKAGE_NAME) return dir;
      } catch {
        // Ignore unreadable or malformed package.json while walking up.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function resolveArgvPiCli(candidate: string): string | undefined {
  if (!exists(candidate)) return undefined;
  const base = basename(candidate);
  if (/^cli\.[cm]?js$/i.test(base)) return candidate;
  if (/^(?:rpc-entry|cli-runtime)\.[cm]?js$/i.test(base)) {
    const siblingCli = join(dirname(candidate), "cli.js");
    if (exists(siblingCli)) return siblingCli;
  }
  const pkgRoot = findPiPackageRoot(candidate);
  if (pkgRoot) return resolvePiPackageCli(pkgRoot);
  return undefined;
}

export function resolvePiCli(): { command: string; args: string[] } {
  const envCli = str(process.env.PI_CLI_JS);
  if (envCli) {
    const p = resolve(envCli);
    if (!exists(p)) throw new Error(`PI_CLI_JS missing: ${p}`);
    return { command: process.execPath, args: [p] };
  }

  const argvEntry = str(process.argv[1]);
  const entry = argvEntry ? resolve(argvEntry) : undefined;
  if (entry) {
    const direct = resolveArgvPiCli(entry);
    if (direct) return { command: process.execPath, args: [direct] };
    try {
      const canonical = realpathSync(entry);
      if (canonical !== entry) {
        const resolved = resolveArgvPiCli(canonical);
        if (resolved) return { command: process.execPath, args: [resolved] };
      }
    } catch {
      // Ignore broken symlinks or virtual paths.
    }
  }

  const isSelfContained =
    process.env.PI_CODING_AGENT === "true" &&
    (entry === resolve(process.execPath) || Boolean(process.versions.bun));
  if (isSelfContained) return { command: process.execPath, args: [] };

  try {
    const pkgCli = resolvePiPackageCli(getPackageDir());
    if (pkgCli) return { command: process.execPath, args: [pkgCli] };
  } catch {
    // Fall through to actionable error when package root cannot be resolved.
  }

  throw new Error(
    "Cannot resolve Pi CLI entry from the current process; set PI_CLI_JS to the Pi cli.js path",
  );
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
  }
  return cfg;
}

export function findAgentDefinition(
  cwd: string,
  agentName?: string,
  projectTrusted = true,
): { config: AgentConfig; found: boolean } {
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
  const candidates = [
    ...(projectTrusted ? [join(cwd, ".pi", "agents", baseName)] : []),
    join(agentHome, "agents", baseName),
    join(homedir(), ".pi", "agents", baseName),
    join(BUILTIN_AGENTS_DIR, baseName),
  ];
  for (const p of candidates) {
    if (exists(p)) {
      return { config: parseAgentFile(p), found: true };
    }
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
  subagentSettings?: SubagentSettings,
  projectTrusted: boolean = true,
): AgentConfig {
  const name = typeof agentName === "string" ? agentName.trim() : "";
  if (!name)
    throw new Error(
      "'agent' is required: pass the name of a role from the roster in the tool description.",
    );
  if (!isValidAgentName(name)) {
    throw new Error("Invalid agent role name: use at most 128 characters and no control or line-separator characters.");
  }
  const { config, found } = findAgentDefinition(cwd, name, projectTrusted);
  if (found) return config;
  // A role explicitly configured in settings is still real even without a
  // document: it carries the role's model/thinking overrides.
  const settings = subagentSettings ?? loadSubagentSettings(cwd, projectTrusted);
  if (
    settings.agents &&
    Object.prototype.hasOwnProperty.call(settings.agents, name)
  )
    return {};
  const known = listDiscoveredAgentNames(cwd, projectTrusted);
  throw new Error(
    `Unknown agent role "${name}". Available roles: ${known.join(", ") || "(none)"}. ` +
      "Use one of the roles above.",
  );
}

/**
 * Roster of selectable agent roles for the tool description, in the spirit of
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
  subagentSettings?: SubagentSettings,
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

  const roleSettings = item.agent
    ? subagentSettings?.agents?.[item.agent]
    : undefined;

  const roleModel = str(roleSettings?.model);
  const agentModel = str(agentCfg.model);
  const defaultModel = str(subagentSettings?.defaultModel);
  const rawModel =
    roleModel ?? agentModel ?? defaultModel ?? str(inheritedModel);

  const roleSuffixThinking = normalize(roleModel?.match(suffixRe)?.[1]);
  const agentSuffixThinking = normalize(agentModel?.match(suffixRe)?.[1]);
  const defaultSuffixThinking = normalize(defaultModel?.match(suffixRe)?.[1]);

  const baseModel = rawModel?.replace(suffixRe, "");
  const thinking =
    normalize(roleSettings?.thinking) ??
    roleSuffixThinking ??
    normalize(agentCfg.thinking) ??
    agentSuffixThinking ??
    normalize(subagentSettings?.defaultThinking) ??
    defaultSuffixThinking ??
    normalize(inheritedThinking);

  const rawTools = item.tools ?? roleSettings?.tools ?? agentCfg.tools;
  const tools =
    inheritCodemode && rawTools && rawTools.length > 0 && !rawTools.includes("codemode")
      ? ["codemode", ...rawTools]
      : rawTools;
  const cwd = item.cwd ? resolve(item.cwd) : undefined;
  const resumeSession = str(item.resume);
  const sessionId = item.id ? str(item.id) : undefined;
  // Budget chain, same shape as the model/thinking chain: call parameter > settings
  // role > agent document > settings global > package constant (applied in runPi).
  // A global default therefore cannot override a role document's own budget, only
  // fill in when the role carries none. Values are re-validated because the agent
  // document and the settings file are both untrusted input.
  const maxTurns =
    parsePositiveInt(item.maxTurns) ??
    parsePositiveInt(roleSettings?.maxTurns) ??
    parsePositiveInt(agentCfg.maxTurns) ??
    parsePositiveInt(subagentSettings?.defaultMaxTurns);
  const rawTimeoutMs =
    parsePositiveInt(item.timeoutMs) ??
    parsePositiveInt(roleSettings?.timeoutMs) ??
    parsePositiveInt(agentCfg.timeoutMs) ??
    parsePositiveInt(subagentSettings?.defaultTimeoutMs);
  const timeoutMs = rawTimeoutMs === undefined ? undefined : Math.min(rawTimeoutMs, MAX_TIMER_MS);

  // Bake the level into the model string whenever a model exists, "off" included:
  // buildPiArgs cannot append through a model id that itself contains a colon.
  if (baseModel && thinking) {
    return {
      model: `${baseModel}:${thinking}`,
      thinking,
      tools,
      cwd,
      name: item.resume ? undefined : item.description,
      sessionId: sessionId || undefined,
      resumeSession: resumeSession || undefined,
      timeoutMs,
      maxTurns,
      env: subagentSettings?.env,
    };
  }
  return {
    model: baseModel || rawModel || undefined,
    thinking,
    tools,
    cwd,
    name: item.resume ? undefined : item.description,
    sessionId: sessionId || undefined,
    resumeSession: resumeSession || undefined,
    timeoutMs,
    maxTurns,
    env: subagentSettings?.env,
  };
}

export function buildPiArgs(cfg: PiRunConfig): string[] {
  const args = ["--mode", "json", "-p"];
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

// ── BoundedBufferCollector ─────────────────────────────────────────────
class BBC {
  private c: Buffer[] = [];
  private len = 0;
  private trunc = 0;
  constructor(private max: number) {}
  append(b: Buffer) {
    if (b.length >= this.max) {
      this.trunc += this.len + b.length - this.max;
      this.c = [b.subarray(b.length - this.max)];
      this.len = this.max;
      return;
    }
    this.c.push(b);
    this.len += b.length;
    while (this.len > this.max) {
      const f = this.c[0]!;
      if (f.length <= this.len - this.max) {
        this.c.shift();
        this.len -= f.length;
        this.trunc += f.length;
      } else {
        const ov = this.len - this.max;
        this.c[0] = f.subarray(ov);
        this.len -= ov;
        this.trunc += ov;
        break;
      }
    }
  }
  toString(): string {
    const body = Buffer.concat(this.c, this.len).toString("utf-8");
    return this.trunc ? `[${this.trunc} bytes truncated]\n${body}` : body;
  }
}

// ── Event parsing ─────────────────────────────────────────────────────
// Pi emits type first; classify oversized events without parsing their payload.
function jsonEventTypePrefix(line: string): string | undefined {
  return /^\s*\{\s*"type"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(line.slice(0, 256))?.[1];
}

function isAssistantMessageEndPrefix(line: string): boolean {
  return jsonEventTypePrefix(line) === "message_end" &&
    /"message"\s*:\s*\{\s*"role"\s*:\s*"assistant"/.test(line.slice(0, 512));
}

function isToolResultMessageEndPrefix(line: string): boolean {
  return jsonEventTypePrefix(line) === "message_end" &&
    /"message"\s*:\s*\{\s*"role"\s*:\s*"toolResult"/.test(line.slice(0, 512));
}

function recoverOversizedToolExecutionEnd(line: string): JsonObject | undefined {
  const match = /^\s*\{\s*"type"\s*:\s*"tool_execution_end"\s*,\s*"toolCallId"\s*:\s*"([^"\\]*)"\s*,\s*"isError"\s*:\s*(true|false)\b/.exec(line.slice(0, 4096));
  if (!match) return undefined;
  return { type: "tool_execution_end", toolCallId: match[1], isError: match[2] === "true" };
}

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
        : hash(`${Date.now()}_${++toolCallCounter}`);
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

function formatPiOutput(stdout: string, stderr: string): string {
  let ft: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const evt = JSON.parse(t) as JsonObject;
      const msg = isObj(evt.message) ? evt.message : null;
      if (evt.type === "message_end" && msg?.role === "assistant") ft = extractText(msg.content);
    } catch {}
  }
  if (ft !== undefined) return ft;
  const raw = stdout || stderr;
  return raw.length > MAX_FALLBACK_OUTPUT_CHARS
    ? `[truncated output]\n${raw.slice(-MAX_FALLBACK_OUTPUT_CHARS)}`
    : raw;
}

/**
 * Environment for a child pi process: the parent's environment, plus the user's
 * `subagent.env` pass-through. `PI_SUBAGENT_CHILD` is applied last on purpose —
 * it is this extension's recursion guard and must not be overridable from
 * settings, or a child would load this extension again and recurse.
 */
export function buildChildEnv(cfg: PiRunConfig): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...cfg.env,
    PI_SUBAGENT_CHILD: "1",
  };
}

// ── Orphan reaper (SIGKILL/crash) ─────────────────────────────────────
// The child pi process is detached. session_shutdown kills it on a normal
// exit, but a SIGKILLed/crashed parent leaves no chance to run cleanup. Each
// child writes a journal; the next extension load kills children whose owner
// is gone. Same contract as background-terminal's reaper.
export const SUBAGENT_ORPHAN_DIR = join(tmpdir(), "pi-subagent");
const SHUTDOWN_WAIT_MS = 5_000;
/** Node timers fire immediately above this; clamp budgets from calls/settings/docs. */
const MAX_TIMER_MS = 2_147_483_647;

interface SubagentJournal {
  sessionId: string;
  sessionFile?: string;
  ownerPid: number;
  ownerStart?: string;
  childPid: number;
  journalPath: string;
  startPath: string;
  startedAt: number;
}

function ensureSubagentOrphanDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (uid === undefined || info.uid !== uid) return false;
      // Migrate directories created by older versions without rejecting their valid journals.
      if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    }
    return true;
  } catch {
    return false;
  }
}

function assertOwnedSubagentStateFile(path: string): void {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`unsafe subagent state file: ${path}`);
  if (process.platform !== "win32") {
    const uid = process.getuid?.();
    if (uid === undefined || info.uid !== uid) throw new Error(`foreign subagent state file: ${path}`);
  }
}

function readOwnedSubagentStateFile(path: string): string {
  assertOwnedSubagentStateFile(path);
  return readFileSync(path, "utf8");
}

function subagentAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
  }
}

function subagentStartCommand(pid: number): [string, string[]] {
  return process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`]]
    : ["ps", ["-p", String(pid), "-o", "lstart="]];
}

/** Stable creation time used while recording a newly spawned child. */
export function subagentProcessStart(pid: number): string {
  try {
    return execFileSync(...subagentStartCommand(pid), {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true,
    }).trim();
  } catch { return ""; }
}

function subagentProcessOutput(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", windowsHide: true }, (error, stdout) => {
      resolve(error ? "" : stdout.trim());
    });
  });
}

async function subagentProcessCommandLine(pid: number): Promise<string | string[]> {
  if (process.platform === "linux") {
    try { return (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").slice(0, -1); }
    catch { return []; }
  }
  if (process.platform === "win32") {
    const output = await subagentProcessOutput("powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine | ConvertTo-Json -Compress`]);
    try { const command: unknown = JSON.parse(output); return typeof command === "string" ? command : ""; }
    catch { return ""; }
  }
  return subagentProcessOutput("ps", ["-p", String(pid), "-o", "command="]);
}

function subagentCommandMatches(sessionId: string, command: string | string[], sessionFile?: string): boolean {
  if (sessionFile) {
    try { assertOwnedSubagentStateFile(sessionFile); } catch { return false; }
    if (typeof command === "string") {
      // Only unambiguous Windows argv: quoted paths work; escaped/partial quotes fail closed.
      if (process.platform !== "win32" || /\\"/.test(command) || !/^(?:"[^"]*"|[^ \t"]+)(?:[ \t]+(?:"[^"]*"|[^ \t"]+))*[ \t]*(?![\s\S])/.test(command)) return false;
      command = (command.match(/"[^"]*"|[^ \t"]+/g) ?? []).map((arg) => arg.startsWith('"') ? arg.slice(1, -1) : arg);
    }
    return command.some((arg, index) => arg === "--session" && command[index + 1] === sessionFile);
  }
  if (Array.isArray(command)) {
    return command.some((arg, index) => (arg === "--session" || arg === "--session-id") && command[index + 1] === sessionId);
  }
  try {
    // A token boundary, not whitespace: Windows quotes the -e script, so the id can be
    // followed by a closing quote.
    return new RegExp(`(?:^|\\s)--session(?:-id)?(?:=|\\s)${sessionId}(?![A-Za-z0-9_-])`).test(command);
  } catch {
    return false;
  }
}

async function killSubagentTree(pid: number): Promise<boolean> {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5000, killSignal: "SIGKILL", windowsHide: true }, (error) => resolve(!error));
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch { return false; }
  }
}

let subagentOwnerStart: string | undefined;

function writeSubagentJournal(sessionId: string, childPid: number, sessionFile?: string): SubagentJournal | undefined {
  try {
    if (!ensureSubagentOrphanDir(SUBAGENT_ORPHAN_DIR)) return undefined;
    const id = `sub_${randomBytes(6).toString("hex")}`;
    const journalPath = join(SUBAGENT_ORPHAN_DIR, `${id}.journal.json`);
    const startPath = join(SUBAGENT_ORPHAN_DIR, `${id}.start`);
    const startedAt = Date.now();
    const ownerStart = subagentOwnerStart ??= subagentProcessStart(process.pid);
    writeFileSync(startPath, subagentProcessStart(childPid), { flag: "wx", mode: 0o600 });
    writeFileSync(
      journalPath,
      JSON.stringify({ sessionId, sessionFile, ownerPid: process.pid, ownerStart, childPid, startPath, startedAt }),
      { flag: "wx", mode: 0o600 },
    );
    return { sessionId, sessionFile, ownerPid: process.pid, ownerStart, childPid, journalPath, startPath, startedAt };
  } catch {
    return undefined;
  }
}

function cleanupSubagentJournal(journal: Pick<SubagentJournal, "journalPath" | "startPath">): void {
  for (const path of [journal.journalPath, journal.startPath]) {
    try { rmSync(path, { force: true }); }
    catch { /* Cleanup must not prevent the close handler from settling the task. */ }
  }
}

const reapersKey = Symbol.for("pi-subagent.orphan-reapers");
const reaperGlobals = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>;
const reapers = reaperGlobals[reapersKey] ??= new Map<string, Promise<void>>();

/** Kill children left by a Pi process that was SIGKILLed or crashed. */
export function reapSubagentOrphans(orphanDir = SUBAGENT_ORPHAN_DIR): Promise<void> {
  const dir = resolve(orphanDir);
  let active = reapers.get(dir);
  if (!active) {
    active = scanSubagentOrphans(dir).finally(() => reapers.delete(dir));
    reapers.set(dir, active);
  }
  return active;
}

async function scanSubagentOrphans(orphanDir: string): Promise<void> {
  if (!ensureSubagentOrphanDir(orphanDir)) return;
  let names: string[];
  try {
    names = readdirSync(orphanDir);
  } catch {
    return;
  }
  const starts = new Map<number, Promise<string>>();
  const terminated = new Set<number>();
  const commands = new Map<number, Promise<string | string[]>>();
  const processStart = (pid: number) => {
    let value = starts.get(pid);
    if (!value) {
      value = subagentProcessOutput(...subagentStartCommand(pid));
      starts.set(pid, value);
    }
    return value;
  };
  for (const name of names) {
    const runOwner = /^run-([1-9][0-9]{0,9})-[A-Za-z0-9]{6}$/.exec(name);
    if (runOwner) {
      const path = join(orphanDir, name);
      try {
        const info = lstatSync(path);
        if (info.isDirectory() && Date.now() - info.mtimeMs > 7 * 24 * 60 * 60 * 1000 && subagentAlive(Number(runOwner[1])) === false) {
          // A resumed task's replay pointer must survive as long as its transcript.
          const aliasRoot = join(path, process.platform === "win32" ? "session" : "session.jsonl");
          const snapshot = (() => {
            try { return JSON.parse(readOwnedSubagentStateFile(join(path, "status.json"))) as { steps?: Array<{ sessionFile?: unknown }> }; }
            catch { return undefined; }
          })();
          const file = snapshot?.steps?.[0]?.sessionFile;
          if (typeof file === "string" && (file === aliasRoot || dirname(file) === aliasRoot)) {
            try {
              if (statSync(file).isFile()) continue;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
            }
          }
          rmSync(path, { recursive: true, force: true });
        }
      } catch {}
      continue;
    }
    if (!name.startsWith("sub_") || !name.endsWith(".journal.json")) continue;
    const journalPath = join(orphanDir, name);
    try {
      const id = name.slice(0, -".journal.json".length);
      if (!id.startsWith("sub_") || !SESSION_ID_PATTERN.test(id)) continue;
      const parsed = JSON.parse(readOwnedSubagentStateFile(journalPath)) as Partial<SubagentJournal>;
      if (typeof parsed.sessionId !== "string" || !SESSION_ID_PATTERN.test(parsed.sessionId)) continue;
      if (parsed.sessionFile !== undefined && (typeof parsed.sessionFile !== "string" || !isAbsolute(parsed.sessionFile) || !basename(parsed.sessionFile).endsWith(`_${parsed.sessionId}.jsonl`))) continue;
      if (typeof parsed.ownerPid !== "number" || !Number.isSafeInteger(parsed.ownerPid) || parsed.ownerPid <= 0) continue;
      if (typeof parsed.childPid !== "number" || !Number.isSafeInteger(parsed.childPid) || parsed.childPid <= 0) continue;
      if (typeof parsed.startedAt !== "number" || !Number.isFinite(parsed.startedAt) || parsed.startedAt <= 0) continue;
      const journal: SubagentJournal = {
        sessionId: parsed.sessionId,
        sessionFile: parsed.sessionFile,
        ownerPid: parsed.ownerPid,
        ownerStart: typeof parsed.ownerStart === "string" ? parsed.ownerStart : undefined,
        childPid: parsed.childPid,
        journalPath,
        startPath: join(orphanDir, `${id}.start`),
        startedAt: parsed.startedAt,
      };
      const ownerAlive = subagentAlive(journal.ownerPid);
      if (ownerAlive !== false) {
        if (ownerAlive === undefined || !journal.ownerStart) continue;
        const ownerStart = await processStart(journal.ownerPid);
        if (!ownerStart || ownerStart === journal.ownerStart) continue;
      }
      if (terminated.has(journal.childPid)) continue;
      const childAlive = subagentAlive(journal.childPid);
      if (childAlive === undefined) continue;
      if (childAlive === false) {
        cleanupSubagentJournal(journal);
        continue;
      }
      let recordedStart = "";
      try {
        recordedStart = readOwnedSubagentStateFile(journal.startPath).trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
      }
      const currentStart = await processStart(journal.childPid);
      let verified = recordedStart !== "" && currentStart !== "" && recordedStart === currentStart;
      if (!recordedStart || !currentStart) {
        let command = commands.get(journal.childPid);
        if (!command) {
          command = subagentProcessCommandLine(journal.childPid);
          commands.set(journal.childPid, command);
        }
        verified = subagentCommandMatches(journal.sessionId, await command, journal.sessionFile);
      }
      if (!verified) {
        // Unknown identity is not evidence that a live child's recovery record is stale.
        if (recordedStart && currentStart && journal.startedAt > 0 && Date.now() - journal.startedAt > 7 * 24 * 60 * 60 * 1000) {
          cleanupSubagentJournal(journal);
        }
        continue;
      }
      if (await killSubagentTree(journal.childPid)) {
        terminated.add(journal.childPid);
        cleanupSubagentJournal(journal);
      }
    } catch {
      // Corrupt journal or a filesystem race: leave it for the next load.
    }
  }
}

const SESSION_RECOVERY_CHUNK_BYTES = 64 * 1024;
const SESSION_RECOVERY_PREFIX_CHARS = 512;

function persistedAssistantPrefix(line: string): boolean | undefined {
  const prefix = line.slice(0, SESSION_RECOVERY_PREFIX_CHARS);
  const type = jsonEventTypePrefix(prefix);
  if (type !== "message") return type === undefined ? undefined : false;
  const match = /^\s*\{\s*"type"\s*:\s*"message"\s*,[\s\S]*?"message"\s*:\s*\{\s*"role"\s*:\s*"([^"\\]+)"/.exec(prefix);
  return match ? match[1] === "assistant" : undefined;
}

function recoverOversizedAssistantMessage(run: RunState): JsonObject {
  const log = sessionLogPath(run);
  if (!log) throw new Error("Oversized assistant message_end could not be recovered: session log not found");
  let latestAssistant: JsonObject | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(log, "r");
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.allocUnsafe(SESSION_RECOVERY_CHUNK_BYTES);
    let line = "";
    let dropping = false;
    let assistantCandidate: boolean | undefined;

    const consumeLine = (complete: string) => {
      if (dropping || complete.length === 0) return;
      const evt = parseJsonEvent(complete.endsWith("\r") ? complete.slice(0, -1) : complete);
      if (evt?.type === "message" && isObj(evt.message) && evt.message.role === "assistant") {
        latestAssistant = evt.message;
      } else if (assistantCandidate) {
        latestAssistant = undefined;
        throw new Error("the persisted assistant message is incomplete or invalid");
      }
    };
    const consume = (text: string) => {
      while (text.length > 0) {
        const newline = text.indexOf("\n");
        const part = newline === -1 ? text : text.slice(0, newline);
        if (!dropping) {
          line += part;
          if (assistantCandidate === undefined && line.length >= SESSION_RECOVERY_PREFIX_CHARS) {
            assistantCandidate = persistedAssistantPrefix(line);
            if (assistantCandidate === undefined) {
              throw new Error("could not identify a persisted session record within " + SESSION_RECOVERY_PREFIX_CHARS + " characters");
            }
            if (assistantCandidate) latestAssistant = undefined;
            else {
              dropping = true;
              line = "";
            }
          }
        }
        if (newline === -1) break;
        consumeLine(line);
        line = "";
        dropping = false;
        assistantCandidate = undefined;
        text = text.slice(newline + 1);
      }
    };

    let bytes: number;
    while ((bytes = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      consume(decoder.write(chunk.subarray(0, bytes)));
    }
    consume(decoder.end());
    consumeLine(line);
  } catch (error) {
    throw new Error("Oversized assistant message_end could not be recovered from " + log + ": " + (error instanceof Error ? error.message : String(error)));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (!latestAssistant) {
    throw new Error("Oversized assistant message_end could not be recovered: no assistant message in " + log);
  }
  if (latestAssistant.stopReason !== "stop") {
    throw new Error("Oversized assistant message_end recovery found stopReason " + String(latestAssistant.stopReason) + " instead of stop");
  }
  return { type: "message_end", message: latestAssistant };
}

// ── Subprocess runner ─────────────────────────────────────────────────
export function runPi(
  cwd: string,
  prompt: string,
  cfg: PiRunConfig,
  state: RunState,
  emit: () => void,
  signal?: AbortSignal,
): Promise<{ output: string; failed: boolean; paused?: boolean }> {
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
      // POSIX: a dedicated process group lets one kill(-pid) reach the whole
      // tree. Windows has no usable group semantics from Node — tree kill goes
      // through taskkill /T /F instead (see killTree).
      detached: !isWin,
    });
    const journal = cli.pid === undefined ? undefined : writeSubagentJournal(state.sessionId, cli.pid, cfg.resumeSessionFile);
    const cleanupJournal = () => {
      if (journal) cleanupSubagentJournal(journal);
    };
    cli.on("close", cleanupJournal);
    cli.on("error", cleanupJournal);
    const stdout = new BBC(MAX_STDOUT);
    const stderr = new BBC(MAX_STDERR);
    const stdoutDecoder = new StringDecoder("utf-8");
    const stderrDecoder = new StringDecoder("utf-8");
    let buf = "";
    let settled = false;
    let aborted = false;
    let streamError: string | undefined;
    let recoveryRequired = false;
    let agentEndSeen = false;
    let finalStop = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let verifyTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineTicker: ReturnType<typeof setInterval> | null = null;

    const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxTurns = cfg.maxTurns ?? DEFAULT_MAX_TURNS;

    // Pi and its tools can spawn descendants; killing only the direct child can
    // orphan them and keep the run streaming. Kill the whole tree: process group
    // on POSIX, taskkill /T /F on Windows.
    const childDead = () => cli.exitCode !== null || cli.signalCode !== null;
    const treeAlive = () => {
      if (cli.pid === undefined) return false;
      if (isWin) return !childDead();
      try { process.kill(-cli.pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    };
    // Direct-kill fallbacks used to fail silently (taskkill spawn errors were
    // swallowed whole). Funnel them through one place that surfaces the failure
    // in stderrTail so a surviving child is at least visible.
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
            process.kill(-pid, sig); // negative pid: the whole process group
          } catch {
            if (!childDead()) killFallback(`process.kill(-pid, ${sig})`);
          }
        }
      } catch {
        killFallback("killTree");
      }
    };

    // SIGTERM, then SIGKILL after a grace period — and verify the kill landed:
    // a tree that survives even SIGKILL gets one more kill plus a surfaced
    // note instead of silently leaking a live subprocess.
    const killSequence = (): void => {
      killTree("SIGTERM");
      killTimer = setTimeout(() => {
        if (!treeAlive()) return;
        killTree("SIGKILL");
        verifyTimer = setTimeout(() => {
          if (!treeAlive()) return;
          killTree("SIGKILL");
          state.stderrTail = appendTail(
            state.stderrTail,
            "\n[subagent] child process survived SIGKILL; kill re-sent\n",
            MAX_TAIL,
          );
          emit();
        }, ABORT_KILL_GRACE_MS);
        verifyTimer?.unref?.();
      }, ABORT_KILL_GRACE_MS);
      killTimer?.unref?.();
    };

    const onAbort = () => abort();
    const done = (v: { output: string; failed: boolean; paused?: boolean }) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (deadlineTicker) clearInterval(deadlineTicker);
      signal?.removeEventListener("abort", onAbort);
      emit();
      resolve(v);
    };

    const pausedResult = (): {
      output: string;
      failed: boolean;
      paused: boolean;
    } => {
      const out = stdout.toString();
      const err = stderr.toString();
      // Report the actual elapsed time, not the configured limit — with the
      // late-timer bug a run showed "timed out after 20m0s" while it had
      // actually run 74m50s, which sent the investigation in circles.
      const elapsedMs = Math.max(
        0,
        (state.finishedAt ?? Date.now()) - (state.startedAt ?? 0),
      );
      const reasonText =
        state.pauseReason === "timeout"
          ? `timed out after ${fmtDur(elapsedMs)} (limit: ${fmtDur(timeoutMs)}, turns: ${state.usage.turns})`
          : `reached maximum limit of ${maxTurns} turns (turns: ${state.usage.turns})`;
      const partialResult = finalize(state, formatPiOutput(out, err));
      const notice = `\n\n---\n⚠️ [Subagent session ${state.sessionId} paused: ${reasonText}]\n💡 To resume this session from where it left off, call: subagent({ agent: ${JSON.stringify(state.agent)}, description: "Continue remaining work", resume: ${JSON.stringify(state.sessionId)}, cwd: ${JSON.stringify(targetCwd)}, task: "Continue the remaining work" })`;
      return {
        output: partialResult ? `${partialResult}${notice}` : notice.trim(),
        failed: false,
        paused: true,
      };
    };

    const abort = (reason?: "timeout" | "max_turns") => {
      if (aborted) return; // one kill sequence per run; aborted is never reset
      aborted = true;
      if (reason) state.pauseReason = reason;
      killSequence();
      // Close drains child output before publishing a terminal result.
    };

    // Deadline enforcement is triple-redundant on purpose. On some hosts the
    // one-shot unref'd timer has been observed firing only minutes-to-an-hour
    // past its deadline (ff 108 / Windows pi-rpc reports): (1) the timer,
    // (2) a check on every processed child event (stdout/stderr activity),
    // (3) a 1s watchdog interval. Any one of them enforces the deadline.
    const startedAt = Date.now();
    const deadline = timeoutMs > 0 ? startedAt + timeoutMs : 0;
    const abortTimeout = (via: string) => {
      const late = Math.max(0, Date.now() - deadline);
      debugLog(
        `timeout abort via ${via}: ${late}ms past deadline (timeoutMs=${timeoutMs})`,
      );
      if (late > 1000) {
        // Clearly anomalous enforcement (>1s late): make it visible in-band.
        state.stderrTail = appendTail(
          state.stderrTail,
          `\n[subagent] timeout enforced via ${via}, ${late}ms past the ${fmtDur(timeoutMs)} deadline\n`,
          MAX_TAIL,
        );
      }
      abort("timeout");
    };
    if (timeoutMs > 0) {
      debugLog(
        `run ${state.sessionId}: timeout timer registered (timeoutMs=${timeoutMs})`,
      );
      timeoutTimer = setTimeout(() => abortTimeout("timer"), timeoutMs);
      timeoutTimer?.unref?.();
      deadlineTicker = setInterval(() => {
        if (!aborted && Date.now() >= deadline)
          abortTimeout("watchdog interval");
      }, 1000);
      deadlineTicker?.unref?.();
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    state.status = "running";
    state.startedAt = startedAt;
    emit();

    const processLine = (line: string) => {
      if (aborted) return;
      if (line.length > MAX_LINE_BUFFER) {
        const type = jsonEventTypePrefix(line);
        if (type === "agent_end") {
          agentEndSeen = true;
          return;
        }
        if (isAssistantMessageEndPrefix(line)) {
          agentEndSeen = false;
          finalStop = false;
          recoveryRequired = true;
          return;
        }
        if (type === "tool_execution_update" || type === "tool_execution_end") {
          agentEndSeen = false;
          finalStop = false;
          const evt = type === "tool_execution_end" ? recoverOversizedToolExecutionEnd(line) : undefined;
          if (evt) {
            applyEvent(state, evt);
            emit();
          }
          return;
        }
        if (type === "turn_end") return;
        if (isToolResultMessageEndPrefix(line)) {
          agentEndSeen = false;
          finalStop = false;
          return;
        }
        streamError = `Subagent JSON event exceeds ${MAX_LINE_BUFFER} characters`;
        abort();
        return;
      }
      const evt = parseJsonEvent(line);
      if (evt?.type === "agent_end") {
        agentEndSeen = true;
      } else if (evt && [
        "agent_start", "turn_start", "message_update", "message_end",
        "tool_execution_start", "tool_execution_update", "tool_execution_end", "auto_retry_start",
      ].includes(String(evt.type))) {
        agentEndSeen = false;
        finalStop = false;
      }
      if (evt?.type === "message_end" && isObj(evt.message) && evt.message.role === "assistant") {
        finalStop = evt.message.stopReason === "stop";
      }
      if (evt && applyEvent(state, evt)) {
        if (evt.type === "message_end") recoveryRequired = false;
        emit();
        if (evt.type === "turn_start" && state.usage.turns >= maxTurns && !aborted) {
          abort("max_turns");
        }
      }
      // Activity-driven deadline check: every child event passes through here,
      // so even with the timeout timer lost the run pauses at the first event
      // past the deadline instead of running unchecked.
      if (!aborted && deadline > 0 && Date.now() >= deadline) {
        abortTimeout("stdout activity");
      }
    };

    let droppingOversizedLine = false;
    const processStdout = (text: string) => {
      let offset = 0;
      while (offset < text.length) {
        const newline = text.indexOf("\n", offset);
        const end = newline < 0 ? text.length : newline;
        if (droppingOversizedLine) {
          if (newline < 0) return;
          droppingOversizedLine = false;
          offset = newline + 1;
          continue;
        }
        const part = text.slice(offset, end);
        const contentLength = buf.length + part.length - (newline >= 0 && part.endsWith("\r") ? 1 : 0);
        if (contentLength > MAX_LINE_BUFFER) {
          processLine(buf + part.slice(0, MAX_LINE_BUFFER + 1 - buf.length));
          buf = "";
          droppingOversizedLine = newline < 0;
          if (newline < 0) return;
          offset = newline + 1;
          continue;
        }
        buf += part;
        if (newline < 0) return;
        processLine(buf.endsWith("\r") ? buf.slice(0, -1) : buf);
        buf = "";
        offset = newline + 1;
      }
    };

    cli.stdout?.on("data", (d: Buffer) => {
      stdout.append(d);
      if (aborted) return;
      processStdout(stdoutDecoder.write(d));
    });

    cli.stderr?.on("data", (d: Buffer) => {
      stderr.append(d);
      state.stderrTail = appendTail(
        state.stderrTail,
        stderrDecoder.write(d),
        MAX_TAIL,
      );
      if (!aborted && deadline > 0 && Date.now() >= deadline) {
        abortTimeout("stderr activity");
      }
    });

    cli.stdin?.on("error", (e: Error & { code?: string }) => {
      if (!settled && !aborted && e.code !== "EPIPE") {
        streamError = e.message;
        abort();
      }
    });

    cli.on("error", (e) => {
      if (settled) return;
      state.status = aborted ? "cancelled" : "failed";
      state.errorMessage = e instanceof Error ? e.message : String(e);
      state.finishedAt = Date.now();
      done({ output: finalizeError(state, state.errorMessage), failed: true });
    });

    cli.on("close", (code) => {
      // A leader can exit before descendants that ignored SIGTERM or closed stdio.
      if (aborted && !isWin) killTree("SIGKILL");
      if (killTimer) clearTimeout(killTimer);
      if (verifyTimer) clearTimeout(verifyTimer);
      if (settled) return;
      processStdout(stdoutDecoder.end());
      if (!droppingOversizedLine && buf.trim()) processLine(buf);
      buf = "";
      const out = stdout.toString();
      const err = stderr.toString();
      state.stderrTail = appendTail("", stderrDecoder.end() || err, MAX_TAIL);
      state.finishedAt = Date.now();

      if (streamError) {
        state.status = "failed";
        state.errorMessage = streamError;
        done({ output: finalizeError(state, streamError), failed: true });
        return;
      }
      if (state.pauseReason) {
        state.status = "paused";
        done(pausedResult());
        return;
      }

      if (aborted) {
        state.status = "cancelled";
        state.errorMessage = "cancelled";
        done({ output: finalize(state, "cancelled"), failed: true });
        return;
      }
      if (recoveryRequired) {
        try {
          applyEvent(state, recoverOversizedAssistantMessage(state));
          recoveryRequired = false;
          finalStop = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          state.status = "failed";
          state.errorMessage = message;
          done({ output: finalizeError(state, message), failed: true });
          return;
        }
      }
      // Print mode can exit zero after an assistant error; the final message is authoritative.
      if (state.errorMessage) {
        state.status = "failed";
        done({ output: finalizeError(state, state.errorMessage), failed: true });
        return;
      }
      if (code === 0 || (agentEndSeen && finalStop)) {
        let output: string;
        try {
          output = deliverFinalResult(state, formatPiOutput(out, err));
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
      const errBrief = err.trim() || out.trim() || `exit ${code ?? "?"}`;
      state.errorMessage =
        errBrief.length > MAX_FALLBACK_OUTPUT_CHARS
          ? errBrief.slice(-MAX_FALLBACK_OUTPUT_CHARS)
          : errBrief;
      done({ output: finalizeError(state, state.errorMessage), failed: true });
    });

    cli.stdin?.end(prompt);
  });
}

export function buildSubagentPrompt(task: string, agentDef: AgentConfig): string {
  if (agentDef.systemPrompt) {
    return `${agentDef.systemPrompt}\n\n---\n## Assigned Task\n${task}`;
  }
  return task;
}

function resolveChildAgentDir(cwd: string, env?: Record<string, string>): string {
  const agentDir = env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR;
  return resolve(cwd, (agentDir || join(homedir(), ".pi", "agent")).replace(/^~(?=$|[/\\])/, () => homedir()));
}

/** Persist parent ownership and serialize every writer of a child transcript. */
export function acquireSubagentSession(
  cwd: string,
  agentDir: string,
  sessionId: string,
  parentSessionId: string,
  resume: boolean,
): { release: () => void; sessionFile?: string } {
  assertSessionIdShape(sessionId, resume ? "resume" : "id");
  const dir = join(agentDir, "subagent-sessions");
  if (!ensureSubagentOrphanDir(dir)) throw new Error("Cannot create private subagent session state: " + dir);
  const ownerPath = join(dir, sessionId + ".json");
  const lockPath = join(dir, sessionId + ".lock");
  const token = JSON.stringify({ pid: process.pid, token: randomBytes(16).toString("hex") });
  try {
    writeFileSync(lockPath, token, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // shortcut: crash locks require manual removal after confirming both processes exited; automatic reclamation needs an OS lock.
    throw new Error("Subagent session is in use or has a crash lock. After confirming its parent and child have exited, remove: " + lockPath);
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (readOwnedSubagentStateFile(lockPath) === token) rmSync(lockPath);
    } catch { /* Leave an unverifiable lock in place instead of deleting another writer's lock. */ }
  };
  try {
    if (!resume) {
      writeFileSync(ownerPath, JSON.stringify({ parentSessionId, cwd: resolve(cwd) }), { flag: "wx", mode: 0o600 });
      return { release };
    }
    let owner: unknown;
    try {
      owner = JSON.parse(readOwnedSubagentStateFile(ownerPath));
    } catch {
      throw new Error("Cannot verify ownership of this child session. Older untracked sessions must be read as history; start a new child.");
    }
    if (!isObj(owner) || owner.parentSessionId !== parentSessionId) {
      throw new Error("Cannot resume a child belonging to another parent session.");
    }
    if (owner.cwd !== resolve(cwd)) throw new Error("Resume must use the child's original cwd: " + String(owner.cwd));
    const sessionFile = sessionLogPath({ cwd, sessionId, agentDir });
    if (!sessionFile) throw new Error("The owned child session has no transcript to resume.");
    assertOwnedSubagentStateFile(sessionFile);
    return { release, sessionFile };
  } catch (error) {
    release();
    throw error;
  }
}

// ── Normalization Helper ──────────────────────────────────────────────
// Session ids reach the child's argv (--session/--session-id), so anything
// beyond letters/digits/-/_ would be argv injection or a silently broken
// resume (audit BYTE-4 #18). Agents get a sanitizer; resume/id get this gate.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function assertSessionIdShape(value: string, field: "resume" | "id"): void {
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new Error(
      field === "resume"
        ? 'Invalid "resume": expected a session id or partial UUID (letters, digits, - or _; max 128 chars).'
        : 'Invalid "id": expected letters, digits, - or _ (max 128 chars).',
    );
  }
}

/** One call = one task (issue 095). Known fields only; model/thinking never pass through. */
export function normalizeTask(input: SubagentInput): SubagentTaskItem {
  const task = String(input.task || "").trim();
  if (!task)
    throw new Error(
      "No task specified. Provide 'task' with the prompt to execute.",
    );
  const agent = (str(input.agent) ?? "").trim();
  if (!agent)
    throw new Error(
      "'agent' is required: pass the name of a role from the roster in the tool description.",
    );
  const description = (str(input.description) ?? "").trim();
  if (!description)
    throw new Error(
      "'description' is required: pass a short 3-5 word label for the task.",
    );
  const resume = input.resume !== undefined ? (str(input.resume) ?? "") : "";
  if (resume) {
    assertSessionIdShape(resume, "resume");
    // The entry also verifies parent ownership and holds a cross-process lock.
    if (!resume.startsWith("sub_"))
      throw new Error(
        'Invalid "resume": only subagent sessions (id starting with "sub_") can be resumed.',
      );
  }
  const id = input.id !== undefined ? (str(input.id) ?? "") : "";
  if (id) assertSessionIdShape(id, "id");
  // Both name the child session; with different values the resolved session would
  // depend on an invisible precedence rule, so make the caller pick one.
  if (resume && id) {
    throw new Error("Pass either 'resume' or 'id', not both.");
  }
  return {
    task,
    description: oneLine(description, 80),
    agent,
    tools: input.tools,
    cwd: input.cwd,
    resume: resume || undefined,
    id: id || undefined,
    timeoutMs:
      typeof input.timeoutMs === "number" && input.timeoutMs > 0
        ? input.timeoutMs
        : undefined,
    maxTurns:
      typeof input.maxTurns === "number" && input.maxTurns > 0
        ? input.maxTurns
        : undefined,
  };
}

/** Plain-text one-liner for the record description, status bar and exit messages (no ANSI). */
export function describeTask(item: SubagentTaskItem): string {
  return item.description || oneLine(item.task, 60);
}

// ── Task Manager ──────────────────────────────────────────────────
export interface SubagentTaskRecord {
  id: string;
  /** Child session id (sub_…); child transcript id. */
  sessionId?: string;
  cwd?: string;
  parentSessionId: string;
  description: string;
  agent?: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "paused";
  output: string;
  startedAt: number;
  finishedAt?: number;
  controller: AbortController;
  notifyOnExit: boolean;
  done?: Promise<void>;
  pauseReason?: "timeout" | "max_turns";
  /** Latest streamed progress; the single source for status bar and menu views. */
  progress?: ProgressDetails;
  notificationPending?: boolean;
  asyncRun?: { dir: string; snapshot?: string; settled?: boolean; resume?: boolean; sessionAlias?: string };
}

export type BackgroundSubagentTask = SubagentTaskRecord;

function asyncRunOutcome(task: SubagentTaskRecord): "completed" | "failed" | "stopped" {
  return task.status === "succeeded" ? "completed" : task.status === "failed" ? "failed" : "stopped";
}

function asyncRunSessionFile(task: SubagentTaskRecord): string | undefined {
  const run = task.progress?.runs[0];
  const file = run ? sessionLogPath(run) : task.sessionId ? sessionLogPath({ sessionId: task.sessionId, cwd: task.cwd }) : undefined;
  if (!file || !task.asyncRun?.resume) return file;
  if (task.asyncRun.sessionAlias) return task.asyncRun.sessionAlias;
  // Give each resumed run its own path alias so hosts that deduplicate by path still follow it.
  const win = process.platform === "win32";
  const link = join(task.asyncRun.dir, win ? "session" : "session.jsonl");
  try {
    symlinkSync(win ? dirname(file) : file, link, win ? "junction" : "file");
    return task.asyncRun.sessionAlias = win ? join(link, basename(file)) : link;
  } catch {
    return file;
  }
}

function publishAsyncRunStatus(task: SubagentTaskRecord): boolean {
  if (!task.asyncRun) return false;
  const outcome = asyncRunOutcome(task);
  const state = !task.asyncRun.settled ? "running" : outcome === "completed" ? "complete" : outcome;
  const sessionFile = asyncRunSessionFile(task);
  const snapshot = JSON.stringify({ state, steps: [{ agent: task.agent ?? "subagent", sessionFile }] });
  if (snapshot === task.asyncRun.snapshot) return Boolean(sessionFile);
  try {
    const temporary = join(task.asyncRun.dir, "status.tmp");
    writeFileSync(temporary, snapshot, { mode: 0o600 });
    renameSync(temporary, join(task.asyncRun.dir, "status.json"));
    task.asyncRun.snapshot = snapshot;
    return Boolean(sessionFile);
  } catch {
    // A status snapshot failure must not stop the child.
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
  task: Pick<SubagentTaskRecord, "id" | "status" | "progress"> & { sessionId?: string; cwd?: string },
  resolveSessionFile: (run: { sessionId: string; cwd: string; agentDir?: string }) => string | undefined = sessionLogPath,
): {
  id: string;
  status: SubagentTaskRecord["status"];
  sessionId?: string;
  cwd?: string;
  sessionFile?: string;
} {
  const run = task.progress?.runs[0];
  const sessionId = run?.sessionId || task.sessionId;
  const cwd = run?.cwd || task.cwd;
  const sessionFile = sessionId && cwd ? resolveSessionFile({ sessionId, cwd, agentDir: run?.agentDir }) : undefined;
  return {
    id: task.id,
    status: task.status,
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
  const lines = [
    `[${task.id}] ${task.agent ?? "subagent"} · ${task.status} · ${elapsed}`,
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
    paused = false,
    progress?: ProgressDetails,
  ): void {
    const t = this.tasks.get(id);
    if (!t) return;
    if (progress) t.progress = cloneProgress(progress);
    t.status = cancelled
      ? "cancelled"
      : paused
        ? "paused"
        : failed
          ? "failed"
          : "succeeded";
    t.output = output;
    t.finishedAt = Date.now();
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

export const SubagentBackgroundManager = SubagentTaskManager;
export type SubagentBackgroundManager = SubagentTaskManager;

// /reload re-evaluates this module. Pin the task *data* (a Map) to a process global so tasks
// started before a reload stay visible and stoppable, but build the manager itself fresh each
// load so its methods always come from the current code. Pinning the instance instead left an
// old prototype alive after an upgrade-reload ("setProgress is not a function", issue 088).
const SUBAGENT_TASKS_KEY = Symbol.for("@bytetrue/pi-subagent.tasks");
const globalStore = globalThis as unknown as Record<
  symbol,
  Map<string, SubagentTaskRecord> | undefined
>;
export const subagentManager: SubagentTaskManager = new SubagentTaskManager(
  (globalStore[SUBAGENT_TASKS_KEY] ??= new Map()),
  true,
);

// ── Background work registry (optional, shared with goal/background-terminal) ──
// Same process-global contract as background-terminal: providers are keyed by a
// stable extension id so a /reload replaces instead of stacking. goal reads this
// to avoid injecting a continuation while a subagent is still working.
export interface BackgroundWorkItem {
  kind: "shell" | "subagent";
  id: string;
  label: string;
}

interface BackgroundWorkProvider {
  running(sessionId: string): BackgroundWorkItem[];
}

const WORK_REGISTRY_KEY = Symbol.for("pi-extensions.background-work");
const workGlobal = globalThis as unknown as Record<
  symbol,
  Map<string, BackgroundWorkProvider> | undefined
>;
const workProviders = (workGlobal[WORK_REGISTRY_KEY] ??= new Map<string, BackgroundWorkProvider>());

workProviders.set("subagent", {
  running: (sessionId) =>
    subagentManager
      .list(sessionId)
      .filter((task) => task.status === "running")
      .map((task) => ({
        kind: "subagent",
        id: task.sessionId ?? task.progress?.runs[0]?.sessionId ?? task.id,
        label: task.agent ? `${task.agent}: ${task.description}` : task.description,
      })),
});

export function runningBackgroundWork(sessionId: string): BackgroundWorkItem[] {
  const items: BackgroundWorkItem[] = [];
  for (const provider of workProviders.values()) {
    try {
      items.push(...provider.running(sessionId));
    } catch {
      // A broken provider must not take the completion notice down.
    }
  }
  return items;
}

// ── Orchestrator ──────────────────────────────────────────────────────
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
): Promise<{
  output: string;
  details: ProgressDetails;
  failed: boolean;
  paused?: boolean;
}> {
  const item = normalizeTask(input);
  if (item.cwd) item.cwd = resolve(cwd, item.cwd);

  // Project-layer settings (env, role model overrides) only load when the
  // project is trusted; runSubagent is the tool's real entry, so the trust
  // decision must arrive here rather than default to trusted (BYTE-5 #1).
  const subagentSettings = loadSubagentSettings(cwd, projectTrusted);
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
  let lastPartialKey = "";
  let closed = false;

  const pushPartial = (force = false) => {
    if (closed || !onUpdate) return;
    const key = progressKey(details);
    if (!force && key === lastPartialKey) return;
    lastPartialKey = key;
    onUpdate({
      content: [{ type: "text", text: "subagent running" }],
      details: cloneProgress(details),
    });
  };

  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < THROTTLE_MS) return;
    lastEmit = now;
    details.updatedAt = now;
    pushPartial(force);
  };

  const finish = (output: string, failed: boolean, paused = false) => {
    closed = true;
    details.final = true;
    details.updatedAt = Date.now();
    return { output, details: cloneProgress(details), failed, paused };
  };

  try {
    const role = item.agent ?? "subagent";
    const sessionId =
      item.resume || item.id || `sub_${randomBytes(6).toString("hex")}`;
    const agentCfg = resolveAgentRole(cwd, item.agent, subagentSettings, projectTrusted);
    const runCfg = resolveRunCfg(
      { ...item, id: sessionId },
      agentCfg,
      inheritedThinking,
      inheritedModel,
      subagentSettings,
      inheritCodemode,
    );
    runCfg.resumeSessionFile = resumeSessionFile;
    const run = newRun(role, role, item.task, sessionId);
    applyRunConfig(run, runCfg);
    run.cwd = runCfg.cwd || cwd;
    run.agentDir = resolveChildAgentDir(run.cwd, runCfg.env);
    details.runs.push(run);
    emit(true);

    // opencode marks a fresh child as spawned by another session; a resumed
    // session already knows the relationship from its own history.
    const prompt = item.resume
      ? buildSubagentPrompt(item.task, agentCfg)
      : ["You are a subagent spawned by another session.", buildSubagentPrompt(item.task, agentCfg)].join("\n\n");
    const result = await runPi(cwd, prompt, runCfg, run, emit, signal);
    return finish(result.output, result.failed, Boolean(result.paused));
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
  pi.registerMessageRenderer?.("subagent-exit", renderExit);
  pi.registerMessageRenderer?.("subagent-notify", renderExit);

  let currentSessionId: string | null = null;
  let updateStatus: (() => void) | undefined;
  let agentBusy = false;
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
  let statusTicker: ReturnType<typeof setInterval> | undefined;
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
    toSummaryDetails(task, sessionLogPath);
  const summarizeCompletionBatches = (batch: BackgroundSubagentTask[]): CompletionMessage[] => {
    const header = `${batch.length} background subagent tasks completed (full results omitted):`;
    const limit = EXIT_BATCH_CHAR_LIMIT - (batch[0]?.asyncRun ? 100 : 0);
    const messages: CompletionMessage[] = [];
    let content = header;
    let tasks: BackgroundSubagentTask[] = [];
    for (const task of batch) {
      const state = task.status === "succeeded" ? "completed" : task.status;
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
    let full = batch.length === 1 ? "" : `${batch.length} background subagent tasks completed:\n\n`;
    for (let index = 0; index < batch.length; index++) {
      const separator = batch.length > 1 && index > 0 ? "\n\n---\n\n" : "";
      const task = batch[index]!;
      const result = formatSubagentExitMessage(task);
      const formatted = task.asyncRun
        ? asyncRunPointer(task) + result.replace(/^(?=Retention-managed async directory: |Session file: )/gm, " ")
        : result;
      if (full.length + separator.length + formatted.length > EXIT_BATCH_CHAR_LIMIT - (task.asyncRun ? 100 : 0)) {
        return summarizeCompletionBatches(batch);
      }
      full += separator + formatted;
    }
    return [{ content: full, tasks: batch, summarized: false }];
  };

  const completionEntries = (batch: BackgroundSubagentTask[]): Completion[] => {
    const withRun = batch.filter((task) => task.asyncRun);
    const messages = [
      ...formatCompletionBatches(batch.filter((task) => !task.asyncRun)),
      ...formatCompletionBatches(withRun.filter((task) => task.status === "succeeded")),
      ...withRun.filter((task) => task.status !== "succeeded").flatMap((task) => formatCompletionBatches([task])),
    ];
    return messages.map((completion) => {
      const tasks = completion.tasks;
      const first = tasks[0]!;
      return {
        ids: tasks.map((task) => task.id),
        message: {
          customType: "subagent-notify",
          content: first.asyncRun ? asyncRunNoticeHeader(first, tasks.length) + "\n" + completion.content : completion.content,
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
      updateStatus?.();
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
    description: "Configure subagent default/role models, thinking levels and budgets",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      await runSubagentCommand(ctx, args);
    },
  });

  // Registration has no trusted session context; project roles join the prompt below.
  const roster = buildAgentRosterText(process.cwd(), false);
  // Budget defaults are advertised from the global settings layer only, and
  // `loadSubagentSettings(cwd, false)` is exactly "global, project layer skipped"
  // — the project layer is applied per run through ctx trust, so the number shown
  // here is the one that is true for a session that has not trusted the project.
  const budgetDefaults = resolveBudgetDefaults(loadSubagentSettings(process.cwd(), false));

  pi.registerTool?.({
    name: "subagent",
    label: "Subagent",
    description: `Delegate ONE self-contained task to an isolated child agent session. 'agent' is required: pass the name of a role from the roster below, matching its trigger description to the job; roles from .pi/agents/ (project or user) are picked up automatically; project documents load only when the project is trusted. 'description' is a short 3-5 word label shown to the user.\n\n${roster}\n\nThe call returns at once with a task id and child sessionID; the full result arrives later as a new message that starts your next turn — until then, continue with other work or end your turn. Do not sleep, poll, or ask the child for status, and work on tasks that do not overlap with the child's files. To run several tasks at once, make multiple subagent calls in the same message; use subagent_status to check one and subagent_stop to stop one. Resume a previous child with its sub_ session id.`,
    promptSnippet:
      "Delegate a self-contained job to a roster role in an isolated child session; the call returns at once and the result arrives later as a new message.",
    // Positive-first wording (decision 001): state the wait model instead of only forbidding polling.
    promptGuidelines: [
      "Delegate any self-contained job to subagent so you stay free to keep working or hand control back to the user",
      "Pass 'agent' with a roster role whose trigger description matches the job — e.g. 'explore' for a read-only codebase search; there is no anonymous child",
      "Pass 'description' as a short 3-5 word label: it titles the child session and the completion notice",
      "After a subagent starts, continue with non-overlapping work or end your turn; its complete output arrives as a new message that starts your next turn. Do not poll or sleep on it",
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
            "Required agent role. Pass the name of a role from the roster in the tool description — a built-in role ('general' for multi-step work, 'explore' for read-only search), or any custom .pi/agents/<name>.md. A name that matches no document is rejected with the list of available roles.",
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
        resume: {
          type: "string",
          description:
            "Optional session id (starts with 'sub_') of a stopped child created by this parent session. Ownership and the original cwd are checked; concurrent use is rejected.",
        },
        timeoutMs: {
          type: "number",
          description:
            `Optional timeout in milliseconds. Default: ${budgetDefaults.timeoutMs} (${fmtDur(budgetDefaults.timeoutMs)}) — the configured global default. A role document's own timeoutMs applies to that role, and this parameter applies to one task. 0 and negative values fall back to the default.`,
        },
        maxTurns: {
          type: "number",
          description:
            `Optional maximum turns before pausing. Default: ${budgetDefaults.maxTurns} — the configured global default. A role document's own maxTurns applies to that role, and this parameter applies to one task. 0 and negative values fall back to the default.`,
        },
      },
      required: ["task", "agent", "description"],
    },
    execute: async (
      _id: string,
      input: SubagentInput,
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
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
      // Fail the tool call before any task is registered: an unknown role must
      // surface as an error the model can correct, not as a silently different
      // child (issue 097).
      const settings = loadSubagentSettings(cwd, projectTrusted);
      resolveAgentRole(cwd, item.agent, settings, projectTrusted);

      // Issue 115: pre-derive the child session id so the launch details can carry
      // the real pointer. runSubagent would otherwise generate its own random id
      // internally, and the two must not diverge. resume wins untouched — injecting
      // id alongside it would point --session and --session-id at the same id.
      const childSessionId = item.resume || item.id || `sub_${randomBytes(6).toString("hex")}`;
      const runInput: SubagentInput = item.resume
        ? cleanInput
        : { ...cleanInput, id: childSessionId };
      // Mirror runPi's cwd resolution: the launch details land in the transcript at
      // once, before the child process exists, so they cannot wait for spawn.
      const launchCwd = item.cwd ? resolve(cwd, item.cwd) : cwd;

      // Pure background (issue 088): the call returns at once; progress streams into
      // the manager record (status bar + /subagent menu) and the result arrives as a
      // Batched completion notice via subagentManager.complete → onExit.
      const taskId = `sub_${randomBytes(6).toString("hex")}`;
      const sessionId =
        ctx?.sessionManager?.getSessionId?.() ?? currentSessionId ?? "default";
      if (item.resume && !ctx?.sessionManager?.getSessionId?.() && !currentSessionId) {
        throw new Error("Cannot verify resume ownership without a parent session id.");
      }
      const lease = acquireSubagentSession(launchCwd, resolveChildAgentDir(launchCwd, settings.env), childSessionId, sessionId, Boolean(item.resume));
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

      record.cwd = launchCwd;
      try {
        if (ensureSubagentOrphanDir(SUBAGENT_ORPHAN_DIR)) {
          const dir = mkdtempSync(join(SUBAGENT_ORPHAN_DIR, `run-${process.pid}-`));
          if (/[\r\n]/.test(dir)) rmSync(dir, { recursive: true });
          else record.asyncRun = { dir, resume: Boolean(item.resume) };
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
      )
        .then((res) => {
          subagentManager.complete(
            taskId,
            res.output,
            res.failed,
            controller.signal.aborted,
            res.paused,
            res.details,
          );
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          subagentManager.complete(
            taskId,
            msg,
            true,
            controller.signal.aborted,
          );
        })
        .finally(lease.release);

      record.done = execution;
      if (record.asyncRun && !publishAsyncRunStatus(record)) {
        // The child can create its transcript without emitting a progress update.
        const discover = setInterval(() => {
          if (record.status !== "running" || publishAsyncRunStatus(record)) clearInterval(discover);
        }, 500);
        discover.unref();
        void execution.finally(() => clearInterval(discover));
      }

      return {
        content: [
          {
            type: "text",
            text: [
              `Subagent started (task ID: ${taskId}, sessionID: ${childSessionId}).`,
              "status: running",
              "Its full result will arrive as a new message. Do not sleep, poll, ask it for status, or duplicate its work; continue on non-overlapping tasks, or end your turn if there is nothing else to do.",
            ].join("\n"),
          },
        ],
        // The transcript's launch record doubles as the durable pointer to the
        // child session. Clone-safe strings only; sessionFile is omitted (the
        // child jsonl may not exist yet; replay locates it from sessionId + cwd).
        details: {
          id: taskId,
          status: "running",
          sessionId: childSessionId,
          cwd: launchCwd,
          ...(record.asyncRun && { mode: "single", runId: taskId, asyncId: taskId, asyncDir: record.asyncRun.dir, results: [] }),
        },
      };
    },
  });

  const findSessionTask = (
    id: string,
    ctx?: PiExtensionContext,
  ): BackgroundSubagentTask | undefined => {
    if (!id) return undefined;
    const task = subagentManager.get(id);
    const sessionId =
      ctx?.sessionManager?.getSessionId?.() ?? currentSessionId ?? "default";
    return task && task.parentSessionId === sessionId ? task : undefined;
  };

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
      "Stop a running subagent task by id. A cancellation notice arrives as a new message.",
    promptSnippet: "Stop one subagent task.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
      },
      required: ["id"],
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

  pi.on?.("session_start", (_event, ctx) => {
    agentBusy = false;
    trackSessionModel(ctx?.model);
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "default";
    currentSessionId = sessionId;
    for (const task of subagentManager.list(sessionId)) {
      if (task.notificationPending) enqueueExit(task);
    }
    // Progress events are throttled and stop while the child thinks, so a 1s ticker
    // keeps the elapsed time honest while anything runs; it is cleared when idle.
    updateStatus = () => {
      const text = formatSubagentStatus(subagentManager.list(sessionId));
      ctx?.ui?.setStatus?.("subagent", text);
      if (text && !statusTicker) {
        statusTicker = setInterval(() => updateStatus?.(), 1000);
        statusTicker.unref?.();
      } else if (!text && statusTicker) {
        clearInterval(statusTicker);
        statusTicker = undefined;
      }
    };
    updateStatus();
    if (!agentBusy) delivery.schedule();
    return reapSubagentOrphans();
  });

  pi.on?.("before_agent_start", (event, ctx) => {
    trackSessionModel(ctx?.model);
    if (!isObj(event) || typeof event.systemPrompt !== "string") return;
    const activeRoster = buildAgentRosterText(ctx?.cwd ?? process.cwd(), ctx?.isProjectTrusted?.() ?? false);
    if (activeRoster !== roster) {
      return { systemPrompt: `${event.systemPrompt}\n\nAvailable subagent roles for this session (use this list over the static tool roster):\n${activeRoster}` };
    }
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
      updateStatus = undefined;
      currentSessionId = null;
      return;
    }

    const sessionId =
      ctx?.sessionManager?.getSessionId?.() ?? currentSessionId ?? "default";
    ctx?.ui?.setStatus?.("subagent", undefined);
    if (statusTicker) {
      clearInterval(statusTicker);
      statusTicker = undefined;
    }
    updateStatus = undefined;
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
  // notice. In this repository the child is a `pi -p` process, so its own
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
