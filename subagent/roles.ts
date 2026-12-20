import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

export interface RoleSearchOptions {
  agentDir?: string;
  builtinDir?: string;
  userAgentsDir?: string;
}

export interface RoleLookupResult {
  config: AgentConfig;
  found: boolean;
  sourcePath?: string;
}

export interface RunConfigInput {
  tools?: string[];
  cwd?: string;
  continueSession?: string;
  id?: string;
  description?: string;
  timeoutMs?: number;
  maxTurns?: number;
  stallTimeoutMs?: number;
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

export const BUILTIN_AGENTS_DIR = fileURLToPath(new URL("./agents", import.meta.url));
export const DEFAULT_STALL_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_TIMER_MS = 2_147_483_647;

/** System-prompt section carrying the per-session role roster. The single authority for
 * the role list: mutating this section lets Pi patch it, where a returned `systemPrompt`
 * would replace the whole prompt and cost the cached prefix. */
export const ROSTER_SECTION = "subagent-roles";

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

const MAX_AGENT_NAME_LENGTH = 128;

const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const MODEL_THINKING_SUFFIX = /^(.*):(off|minimal|low|medium|high|xhigh|max)$/i;

function nonEmptyTrimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeThinkingLevel(value: unknown): string | undefined {
  const normalized = nonEmptyTrimmed(value)?.toLowerCase();
  return normalized && THINKING_LEVELS.has(normalized) ? normalized : undefined;
}

/**
 * Single canonical rule for resolving the Pi agent configuration directory.
 * Trims input, falls back to `~/.pi/agent` when unset/empty/whitespace, expands a
 * leading `~`, and resolves relative paths against `cwd` (or `process.cwd()`).
 */
export function resolveAgentDir(cwd?: string, explicitAgentDir?: string): string {
  const raw = nonEmptyTrimmed(
    explicitAgentDir !== undefined ? explicitAgentDir : process.env.PI_CODING_AGENT_DIR,
  );
  const base = raw ?? join(homedir(), ".pi", "agent");
  const expanded = base.replace(/^~(?=$|[/\\])/, () => homedir());
  return cwd ? resolve(cwd, expanded) : resolve(expanded);
}

/**
 * Single canonical parser for `<model>:<thinking-level>` suffixes.
 * Unknown suffixes remain part of the model identifier; thinking levels are
 * normalized to lowercase and validated against the supported level set.
 */
export function splitModelThinking(
  model?: string,
  fallbackThinking?: string,
): { model?: string; thinking?: string } {
  const trimmed = nonEmptyTrimmed(model);
  const match = trimmed ? MODEL_THINKING_SUFFIX.exec(trimmed) : null;
  return {
    model: match ? match[1] : trimmed,
    thinking: match?.[2]?.toLowerCase() ?? normalizeThinkingLevel(fallbackThinking),
  };
}

export function isValidAgentName(value: string): boolean {
  const name = value.trim();
  return (
    name.length > 0 &&
    name.length <= MAX_AGENT_NAME_LENGTH &&
    !/[\u0000-\u001F\u007F-\u009F\u2028\u2029\\/]/.test(name) &&
    !name.includes("..")
  );
}

function parsePositiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** Like parsePositiveInt, but keeps 0 (it is meaningful for the stall watchdog: disabled). */
export function parseNonNegativeInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

function splitFrontmatter(content: string): { fm: string; body: string } {
  const stripped = content.replace(/^\uFEFF/, "");
  const match = stripped.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return match
    ? { fm: match[1] ?? "", body: stripped.slice(match[0].length) }
    : { fm: "", body: stripped };
}

function parseAgentText(text: string): AgentConfig {
  if (!text) return {};
  const { fm, body } = splitFrontmatter(text);
  const cfg: AgentConfig = { systemPrompt: body.trim() || undefined };
  for (const rawLine of fm.split(/\r?\n/)) {
    const match = rawLine.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1] ?? "";
    const value = (match[2] ?? "").trim().replace(/^["']|["']$/g, "");
    if (key === "model") cfg.model = value || undefined;
    else if (key === "description") cfg.description = value || undefined;
    else if (key === "thinking") cfg.thinking = value || undefined;
    else if (key === "tools") {
      cfg.tools = value
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    }
    // Role documents are untrusted input: reject non-positive or non-numeric budgets.
    else if (key === "maxTurns") cfg.maxTurns = parsePositiveInt(Number(value));
    else if (key === "timeoutMs") cfg.timeoutMs = parsePositiveInt(Number(value));
    // stallTimeoutMs admits 0 to disable the watchdog; a blank value must not coerce via Number("") === 0.
    else if (key === "stallTimeoutMs") {
      cfg.stallTimeoutMs = value ? parseNonNegativeInt(Number(value)) : undefined;
    }
  }
  return cfg;
}

function readRoleFileIfPresent(filePath: string, verifyFile = true): string | undefined {
  try {
    if (verifyFile && !statSync(filePath).isFile()) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

export function parseAgentFile(filePath: string): AgentConfig {
  const text = readRoleFileIfPresent(filePath);
  return text ? parseAgentText(text) : {};
}

function resolveRoleDirs(
  cwd: string,
  projectTrusted: boolean,
  options?: RoleSearchOptions,
): { builtinDir: string; overrideDirs: string[] } {
  const builtinDir = options?.builtinDir ?? BUILTIN_AGENTS_DIR;
  const agentDir = resolveAgentDir(cwd, options?.agentDir);
  const userAgentsDir = options?.userAgentsDir ?? join(homedir(), ".pi", "agents");
  const overrideDirs = [
    ...(projectTrusted ? [join(cwd, ".pi", "agents")] : []),
    join(agentDir, "agents"),
    ...(userAgentsDir ? [userAgentsDir] : []),
  ];
  return { builtinDir, overrideDirs };
}

interface ScannedRoleFile {
  path: string;
  isSymlink: boolean;
}

function scanRoleDir(dir: string): Array<{ name: string; file: ScannedRoleFile }> {
  try {
    const out: Array<{ name: string; file: ScannedRoleFile }> = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      const name = entry.name.slice(0, -3).trim().toLowerCase();
      if (!isValidAgentName(name)) continue;
      out.push({ name, file: { path: join(dir, entry.name), isSymlink: entry.isSymbolicLink() } });
    }
    return out;
  } catch {
    return [];
  }
}

function mergeRoleConfigs(baseConfig: AgentConfig | undefined, overrideConfig: AgentConfig): AgentConfig {
  if (!baseConfig) return overrideConfig;
  const definedEntries = Object.entries(overrideConfig).filter(([, value]) => value !== undefined);
  return { ...baseConfig, ...Object.fromEntries(definedEntries) };
}

interface DiscoveredRole {
  name: string;
  config: AgentConfig;
  sourcePath: string;
  isBuiltin: boolean;
  builtinPath?: string;
}

/**
 * Scans role directories once and reads/parses each winning role document (plus its
 * built-in base template when present) at most once per pass.
 */
function discoverRoles(
  cwd: string,
  projectTrusted: boolean,
  options?: RoleSearchOptions,
): DiscoveredRole[] {
  const { builtinDir, overrideDirs } = resolveRoleDirs(cwd, projectTrusted, options);
  const builtinFiles = new Map<string, ScannedRoleFile>();
  for (const { name, file } of scanRoleDir(builtinDir)) {
    if (!builtinFiles.has(name)) builtinFiles.set(name, file);
  }
  const overrideFiles = new Map<string, ScannedRoleFile[]>();
  for (const dir of overrideDirs) {
    for (const { name, file } of scanRoleDir(dir)) {
      let list = overrideFiles.get(name);
      if (!list) {
        list = [];
        overrideFiles.set(name, list);
      }
      list.push(file);
    }
  }
  const names = Array.from(new Set([...builtinFiles.keys(), ...overrideFiles.keys()])).sort();
  const discovered: DiscoveredRole[] = [];
  for (const name of names) {
    const builtin = builtinFiles.get(name);
    const builtinText = builtin ? readRoleFileIfPresent(builtin.path, builtin.isSymlink) : undefined;
    const baseConfig = builtinText !== undefined ? parseAgentText(builtinText) : undefined;

    let winningOverride: { path: string; config: AgentConfig } | undefined;
    for (const candidate of overrideFiles.get(name) ?? []) {
      const text = readRoleFileIfPresent(candidate.path, candidate.isSymlink);
      if (text !== undefined) {
        winningOverride = { path: candidate.path, config: parseAgentText(text) };
        break;
      }
    }

    if (winningOverride) {
      discovered.push({
        name,
        config: mergeRoleConfigs(baseConfig, winningOverride.config),
        sourcePath: winningOverride.path,
        isBuiltin: baseConfig !== undefined,
        builtinPath: baseConfig !== undefined ? builtin?.path : undefined,
      });
    } else if (baseConfig !== undefined && builtin) {
      discovered.push({
        name,
        config: baseConfig,
        sourcePath: builtin.path,
        isBuiltin: true,
        builtinPath: builtin.path,
      });
    }
  }
  return discovered;
}

export function listDiscoveredAgentNames(
  cwd: string,
  projectTrusted = false,
  options?: RoleSearchOptions,
): string[] {
  const { builtinDir, overrideDirs } = resolveRoleDirs(cwd, projectTrusted, options);
  const seen = new Set<string>();
  for (const dir of [builtinDir, ...overrideDirs]) {
    for (const { name } of scanRoleDir(dir)) {
      seen.add(name);
    }
  }
  return Array.from(seen).sort();
}

export function findAgentDefinition(
  cwd: string,
  agentName?: string,
  projectTrusted = true,
  options?: RoleSearchOptions,
): RoleLookupResult {
  if (!agentName || !isValidAgentName(agentName)) return { config: {}, found: false };
  const sanitized = agentName.trim().toLowerCase();
  const baseName = sanitized.endsWith(".md") ? sanitized : `${sanitized}.md`;
  const { builtinDir, overrideDirs } = resolveRoleDirs(cwd, projectTrusted, options);
  const builtinPath = join(builtinDir, baseName);
  const builtinText = readRoleFileIfPresent(builtinPath);
  const baseConfig = builtinText !== undefined ? parseAgentText(builtinText) : undefined;

  for (const dir of overrideDirs) {
    const candidatePath = join(dir, baseName);
    const text = readRoleFileIfPresent(candidatePath);
    if (text !== undefined) {
      return {
        config: mergeRoleConfigs(baseConfig, parseAgentText(text)),
        found: true,
        sourcePath: candidatePath,
      };
    }
  }
  if (baseConfig !== undefined) {
    return { config: baseConfig, found: true, sourcePath: builtinPath };
  }
  return { config: {}, found: false };
}

/**
 * Load the role document for a named Subagent Role, rejecting unknown or invalid names
 * with the list of available roles so the caller can correct itself.
 */
export function resolveAgentRole(
  cwd: string,
  agentName?: string,
  projectTrusted = true,
  options?: RoleSearchOptions,
): AgentConfig {
  const name = typeof agentName === "string" ? agentName.trim() : "";
  if (!name) {
    throw new Error(
      "'agent' is required: pass the name of a role from the roster in the system prompt.",
    );
  }
  if (!isValidAgentName(name)) {
    throw new Error(
      "Invalid agent role name: use at most 128 characters and no control or line-separator characters.",
    );
  }
  const { config, found } = findAgentDefinition(cwd, name, projectTrusted, options);
  if (found) return config;
  const known = listDiscoveredAgentNames(cwd, projectTrusted, options);
  throw new Error(
    `Unknown agent role "${name}". Available roles: ${known.join(", ") || "(none)"}. ` +
      "Use one of the roles above.",
  );
}

export function buildSubagentPrompt(task: string, agentDef: AgentConfig): string {
  if (agentDef.systemPrompt) {
    return `${agentDef.systemPrompt}\n\n---\n## Assigned Task\n${task}`;
  }
  return task;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

/**
 * Single model/thinking resolution rule shared by `/subagent-config` and `resolveRunConfig`.
 * The parent's thinking level is a per-model setting: inherit it only when the child runs
 * the parent's base model (whether inherited or named explicitly by the role).
 */
function resolveRoleModelThinking(
  agentCfg: Pick<AgentConfig, "model" | "thinking">,
  inheritedModel?: string,
  inheritedThinking?: string,
): { model?: string; thinking?: string; sameModel: boolean } {
  const agentModel = nonEmptyTrimmed(agentCfg.model);
  const parentModel = nonEmptyTrimmed(inheritedModel);
  const splitAgent = splitModelThinking(agentModel);
  const splitParent = splitModelThinking(parentModel);
  const baseModel = agentModel !== undefined ? splitAgent.model : splitParent.model;
  const sameModel = agentModel === undefined || baseModel === splitParent.model;
  const thinking =
    normalizeThinkingLevel(agentCfg.thinking) ??
    splitAgent.thinking ??
    (sameModel ? normalizeThinkingLevel(inheritedThinking) : undefined);
  const model =
    baseModel && thinking ? `${baseModel}:${thinking}` : baseModel || agentModel || parentModel;
  return { model, thinking, sameModel };
}

function formatRoleThinkingLabel(
  config: Pick<AgentConfig, "model" | "thinking">,
  parentModel?: string,
): string {
  const resolved = resolveRoleModelThinking(config, parentModel);
  if (resolved.thinking) return resolved.thinking;
  return resolved.sameModel ? "inherit" : "child default";
}

/**
 * Roster of selectable agent roles for the system-prompt section: one line per role,
 * parsed in a single pass across built-in, global, legacy user, and (trusted) project scopes.
 */
export function buildAgentRosterText(
  cwd: string,
  projectTrusted = false,
  options?: RoleSearchOptions,
): string {
  return discoverRoles(cwd, projectTrusted, options)
    .map(({ name, config }) => {
      const description = config.description?.trim();
      return `- ${name}: ${description ?? "This subagent should only be called when explicitly requested."}`;
    })
    .join("\n");
}

export function describeActiveRolesForPrompt(
  cwd: string,
  projectTrusted: boolean,
  parentModel?: string,
  options?: RoleSearchOptions,
): string {
  const roles = discoverRoles(cwd, projectTrusted, options);
  if (roles.length === 0) return "(none)";
  return roles
    .map(({ name, config, sourcePath, isBuiltin, builtinPath }) => {
      const origin = isBuiltin
        ? sourcePath !== builtinPath
          ? `built-in overridden by ${sourcePath}`
          : "built-in default"
        : sourcePath;
      const parts = [
        origin,
        `model=${config.model ?? "inherit"}`,
        `thinking=${formatRoleThinkingLabel(config, parentModel)}`,
        `tools=${config.tools ? config.tools.join(",") : "inherit"}`,
        `maxTurns=${config.maxTurns ?? "none"}`,
        `timeoutMs=${config.timeoutMs ? formatDuration(config.timeoutMs) : "none"}`,
      ];
      return `- ${name} (${parts.join(", ")})`;
    })
    .join("\n");
}

export async function runSubagentConfigCommand(
  pi: { sendUserMessage: (content: string) => void },
  args = "",
  ctx?: { cwd?: string; isProjectTrusted?: () => boolean; model?: { provider?: string; id?: string } },
  options?: RoleSearchOptions,
): Promise<void> {
  const cwd = ctx?.cwd ?? process.cwd();
  const trusted = ctx?.isProjectTrusted?.() ?? true;
  const parentModel = ctx?.model?.provider && ctx.model.id
    ? `${ctx.model.provider}/${ctx.model.id}`
    : undefined;
  const activeSummary = `Current roles:\n${describeActiveRolesForPrompt(cwd, trusted, parentModel, options)}`;
  const trimmed = args.trim();
  const message = trimmed
    ? `${SUBAGENT_GUIDE_PROMPT}\n\n${activeSummary}\n\nUser request: ${trimmed}`
    : `${SUBAGENT_GUIDE_PROMPT}\n\n${activeSummary}`;
  pi.sendUserMessage(message);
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

export function resolveRunConfig(
  item: RunConfigInput,
  agentCfg: AgentConfig,
  inheritedThinking?: string,
  inheritedModel?: string,
  inheritCodemode?: boolean,
): PiRunConfig {
  const { model, thinking } = resolveRoleModelThinking(agentCfg, inheritedModel, inheritedThinking);
  const rawTools = item.tools ?? agentCfg.tools;
  const tools =
    inheritCodemode && rawTools && rawTools.length > 0 && !rawTools.includes("codemode")
      ? ["codemode", ...rawTools]
      : rawTools;
  const cwd = item.cwd ? resolve(item.cwd) : undefined;
  const resumeSession = nonEmptyTrimmed(item.continueSession);
  const sessionId = item.id ? nonEmptyTrimmed(item.id) : undefined;
  const maxTurns = parsePositiveInt(item.maxTurns) ?? parsePositiveInt(agentCfg.maxTurns);
  const rawTimeoutMs = parsePositiveInt(item.timeoutMs) ?? parsePositiveInt(agentCfg.timeoutMs);
  const timeoutMs = rawTimeoutMs === undefined ? undefined : Math.min(rawTimeoutMs, MAX_TIMER_MS);
  const rawStallTimeoutMs =
    parseNonNegativeInt(item.stallTimeoutMs) ??
    parseNonNegativeInt(agentCfg.stallTimeoutMs) ??
    DEFAULT_STALL_TIMEOUT_MS;
  const stallTimeoutMs = rawStallTimeoutMs === 0 ? 0 : Math.min(rawStallTimeoutMs, MAX_TIMER_MS);

  return {
    model,
    thinking,
    tools,
    cwd,
    name: item.continueSession ? undefined : item.description,
    sessionId,
    resumeSession,
    timeoutMs,
    maxTurns,
    stallTimeoutMs,
  };
}
