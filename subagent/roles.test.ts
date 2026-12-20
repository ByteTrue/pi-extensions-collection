import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_AGENTS_DIR,
  DEFAULT_STALL_TIMEOUT_MS,
  MAX_TIMER_MS,
  ROSTER_SECTION,
  SUBAGENT_GUIDE_PROMPT,
  buildAgentRosterText,
  buildSubagentPrompt,
  describeActiveRolesForPrompt,
  findAgentDefinition,
  isCodemodeActive,
  isValidAgentName,
  listDiscoveredAgentNames,
  parseAgentFile,
  resolveAgentDir,
  resolveAgentRole,
  resolveRunConfig,
  runSubagentConfigCommand,
  splitModelThinking,
  type RoleSearchOptions,
} from "./roles.js";

describe("resolveAgentDir", () => {
  it("falls back to ~/.pi/agent when explicit value is empty or whitespace", () => {
    const fallback = resolve(join(homedir(), ".pi", "agent"));
    expect(resolveAgentDir(undefined, "")).toBe(fallback);
    expect(resolveAgentDir(undefined, "   ")).toBe(fallback);
  });

  it("expands leading tilde to homedir without reading env", () => {
    expect(resolveAgentDir(undefined, "~")).toBe(resolve(homedir()));
    expect(resolveAgentDir(undefined, "~/custom-agent")).toBe(resolve(join(homedir(), "custom-agent")));
    expect(resolveAgentDir(undefined, "~\\custom-agent")).toBe(
      process.platform === "win32"
        ? resolve(join(homedir(), "custom-agent"))
        : resolve(`${homedir()}\\custom-agent`),
    );
  });

  it("resolves relative paths against the supplied cwd and preserves absolute paths", () => {
    const workspace = resolve("workspace-root");
    expect(resolveAgentDir(workspace, "./local-agent")).toBe(resolve(workspace, "local-agent"));
    const abs = resolve("absolute-agent");
    expect(resolveAgentDir(workspace, abs)).toBe(abs);
  });

  it("trims whitespace around explicit paths", () => {
    const abs = resolve("trimmed-agent");
    expect(resolveAgentDir(undefined, `  ${abs}  `)).toBe(abs);
  });
});

describe("splitModelThinking", () => {
  it("splits case-insensitive thinking level suffixes from model identifiers", () => {
    expect(splitModelThinking("anthropic/claude-3-7-sonnet:HIGH")).toEqual({
      model: "anthropic/claude-3-7-sonnet",
      thinking: "high",
    });
    expect(splitModelThinking("openai/gpt-4o:off", "high")).toEqual({
      model: "openai/gpt-4o",
      thinking: "off",
    });
    expect(splitModelThinking("vendor/model:xhigh")).toEqual({
      model: "vendor/model",
      thinking: "xhigh",
    });
    expect(splitModelThinking("vendor/model:max")).toEqual({
      model: "vendor/model",
      thinking: "max",
    });
  });

  it("keeps unknown colon suffixes on the model name and uses normalized fallback thinking", () => {
    expect(splitModelThinking("ollama/llama3:8b", "MEDIUM")).toEqual({
      model: "ollama/llama3:8b",
      thinking: "medium",
    });
    expect(splitModelThinking("vendor/model", "not-a-level")).toEqual({
      model: "vendor/model",
      thinking: undefined,
    });
    expect(splitModelThinking(undefined, "low")).toEqual({
      model: undefined,
      thinking: "low",
    });
  });
});

interface RoleFixtures {
  root: string;
  cwd: string;
  agentDir: string;
  builtinDir: string;
  userAgentsDir: string;
  options: RoleSearchOptions;
}

function createRoleFixtures(): RoleFixtures {
  const root = mkdtempSync(join(tmpdir(), "subagent-roles-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent-home");
  const builtinDir = join(root, "builtin-agents");
  const userAgentsDir = join(root, "legacy-user-agents");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  mkdirSync(builtinDir, { recursive: true });
  mkdirSync(userAgentsDir, { recursive: true });
  return { root, cwd, agentDir, builtinDir, userAgentsDir, options: { agentDir, builtinDir, userAgentsDir } };
}

function writeRole(dir: string, name: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${name}.md`);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

describe("Subagent Role parsing, discovery, and override merging", () => {
  let fx: RoleFixtures;

  beforeEach(() => {
    fx = createRoleFixtures();
  });

  afterEach(() => {
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("parses frontmatter fields, strips BOM, rejects invalid budgets, and preserves stallTimeoutMs: 0", () => {
    const file = writeRole(
      fx.builtinDir,
      "researcher",
      "\uFEFF---\nmodel: anthropic/claude-3-7-sonnet\nthinking: high\ndescription: Deep reader\ntools: read, grep, find\nmaxTurns: 220\ntimeoutMs: 3600000\nstallTimeoutMs: 0\n---\n\nYou are an expert researcher.\n",
    );
    expect(parseAgentFile(file)).toEqual({
      model: "anthropic/claude-3-7-sonnet",
      thinking: "high",
      description: "Deep reader",
      tools: ["read", "grep", "find"],
      maxTurns: 220,
      timeoutMs: 3600000,
      stallTimeoutMs: 0,
      systemPrompt: "You are an expert researcher.",
    });

    const bomNoNewline = writeRole(fx.builtinDir, "bom-agent", "\uFEFF---\nmodel: vendor/model\n---");
    expect(parseAgentFile(bomNoNewline)).toEqual({ model: "vendor/model", systemPrompt: undefined });

    const invalidBudgets = writeRole(
      fx.builtinDir,
      "bad-budgets",
      "---\nmaxTurns: 0\ntimeoutMs: -5\nstallTimeoutMs: \nmodel: p/m\n---\nbody\n",
    );
    const parsed = parseAgentFile(invalidBudgets);
    expect(parsed.maxTurns).toBeUndefined();
    expect(parsed.timeoutMs).toBeUndefined();
    expect(parsed.stallTimeoutMs).toBeUndefined();
    expect(parsed.model).toBe("p/m");

    expect(parseAgentFile(join(fx.builtinDir, "missing.md"))).toEqual({});

    const emptyTools = writeRole(fx.builtinDir, "no-tools", "---\ntools: \n---\nbody");
    expect(parseAgentFile(emptyTools).tools).toEqual([]);
  });

  it("ships exactly the built-in general and explore roles", () => {
    const builtinOnly: RoleSearchOptions = {
      agentDir: fx.agentDir,
      userAgentsDir: fx.userAgentsDir,
    };
    expect(BUILTIN_AGENTS_DIR.endsWith(join("subagent", "agents"))).toBe(true);
    expect(listDiscoveredAgentNames(fx.cwd, false, builtinOnly)).toEqual(["explore", "general"]);

    const general = findAgentDefinition(fx.cwd, "general", false, builtinOnly);
    expect(general.found).toBe(true);
    expect(general.config.description).toContain("General-purpose agent for researching complex questions");
    expect(general.config.systemPrompt).toBeUndefined();
    expect(general.config.tools).toBeUndefined();

    const explore = findAgentDefinition(fx.cwd, "explore", false, builtinOnly);
    expect(explore.found).toBe(true);
    expect(explore.config.systemPrompt).toContain("You are a file search specialist");
    expect(explore.config.description).toContain("Fast agent specialized for exploring codebases");
    expect(explore.config.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
    expect(explore.config.tools).not.toContain("edit");
    expect(explore.config.tools).not.toContain("write");

    expect(findAgentDefinition(fx.cwd, "reviewer", false, builtinOnly).found).toBe(false);
    expect(findAgentDefinition(fx.cwd, "plan", false, builtinOnly).found).toBe(false);
    expect(findAgentDefinition(fx.cwd, "general-purpose", false, builtinOnly).found).toBe(false);
  });

  it("merges partial overrides onto built-ins and enforces project > global > legacy user precedence", () => {
    writeRole(
      fx.builtinDir,
      "explore",
      "---\ndescription: Built-in explore\ntools: read, grep, find\n---\nBuilt-in prompt\n",
    );
    writeRole(
      fx.userAgentsDir,
      "explore",
      "---\nmodel: legacy/model\n---\n",
    );
    const fromLegacy = findAgentDefinition(fx.cwd, "explore", false, fx.options);
    expect(fromLegacy.config.model).toBe("legacy/model");
    expect(fromLegacy.config.tools).toEqual(["read", "grep", "find"]);
    expect(fromLegacy.config.systemPrompt).toBe("Built-in prompt");
    expect(fromLegacy.sourcePath).toBe(join(fx.userAgentsDir, "explore.md"));

    const globalFile = writeRole(
      join(fx.agentDir, "agents"),
      "explore",
      "---\nmodel: global/model\nthinking: low\n---\n",
    );
    const fromGlobal = findAgentDefinition(fx.cwd, "explore", false, fx.options);
    expect(fromGlobal.config.model).toBe("global/model");
    expect(fromGlobal.config.thinking).toBe("low");
    expect(fromGlobal.config.description).toBe("Built-in explore");
    expect(fromGlobal.config.systemPrompt).toBe("Built-in prompt");
    expect(fromGlobal.sourcePath).toBe(globalFile);

    const projectFile = writeRole(
      join(fx.cwd, ".pi", "agents"),
      "explore",
      "---\nmodel: project/model\n---\nProject prompt\n",
    );
    // Untrusted projects ignore project-local overrides and roles.
    const untrusted = findAgentDefinition(fx.cwd, "explore", false, fx.options);
    expect(untrusted.config.model).toBe("global/model");
    expect(untrusted.sourcePath).toBe(globalFile);

    const trusted = findAgentDefinition(fx.cwd, "explore", true, fx.options);
    expect(trusted.config.model).toBe("project/model");
    expect(trusted.config.tools).toEqual(["read", "grep", "find"]);
    expect(trusted.config.systemPrompt).toBe("Project prompt");
    expect(trusted.sourcePath).toBe(projectFile);
  });

  it("ignores broken symlinks or directory entries named .md and falls back cleanly", () => {
    writeRole(fx.builtinDir, "explore", "---\ndescription: Built-in\n---\nBuilt-in body\n");
    const projectDir = join(fx.cwd, ".pi", "agents");
    mkdirSync(join(projectDir, "explore.md"), { recursive: true });
    try {
      symlinkSync(join(fx.root, "does-not-exist.md"), join(projectDir, "ghost.md"));
    } catch {
      // Symlink creation can require privileges on some Windows setups.
    }

    const resolved = findAgentDefinition(fx.cwd, "explore", true, fx.options);
    expect(resolved.found).toBe(true);
    expect(resolved.config.description).toBe("Built-in");
    expect(findAgentDefinition(fx.cwd, "ghost", true, fx.options).found).toBe(false);
  });

  it("validates role names, rejects traversal and prompt injection, and lists available roles on unknown names", () => {
    writeRole(fx.builtinDir, "explore", "---\ndescription: Explore\n---\nBody");
    writeRole(join(fx.cwd, ".pi", "agents"), "db.sleuth", "DB sleuth role");
    writeRole(join(fx.cwd, ".pi", "agents"), "database explore", "Database explore role");
    writeRole(join(fx.cwd, ".pi", "agents"), "审查员", "Reviewer role");
    writeRole(join(fx.cwd, ".pi", "agents"), "a".repeat(129), "Oversized role");

    expect(isValidAgentName("db.sleuth")).toBe(true);
    expect(isValidAgentName("database explore")).toBe(true);
    expect(isValidAgentName("审查员")).toBe(true);
    expect(isValidAgentName("project\nINJECT_INSTRUCTION")).toBe(false);
    expect(isValidAgentName("../../etc/passwd")).toBe(false);
    expect(isValidAgentName("a".repeat(129))).toBe(false);
    expect(isValidAgentName("   ")).toBe(false);

    expect(findAgentDefinition(fx.cwd, "../../etc/passwd", true, fx.options).found).toBe(false);
    expect(() => resolveAgentRole(fx.cwd, undefined, true, fx.options)).toThrow(/'agent' is required/);
    expect(() => resolveAgentRole(fx.cwd, "   ", true, fx.options)).toThrow(/'agent' is required/);
    expect(() => resolveAgentRole(fx.cwd, "project\nINJECT", true, fx.options)).toThrow(/Invalid agent role name/);
    expect(() => resolveAgentRole(fx.cwd, "plan", true, fx.options)).toThrow(
      /Unknown agent role "plan".*Available roles:.*explore.*Use one of the roles above/,
    );
    expect(resolveAgentRole(fx.cwd, "db.sleuth", true, fx.options).systemPrompt).toBe("DB sleuth role");
    expect(resolveAgentRole(fx.cwd, "database explore", true, fx.options).systemPrompt).toBe("Database explore role");
    expect(resolveAgentRole(fx.cwd, "审查员", true, fx.options).systemPrompt).toBe("Reviewer role");
    expect(listDiscoveredAgentNames(fx.cwd, true, fx.options)).not.toContain("a".repeat(129));
  });

  it("ignores project-only roles when projectTrusted is false", () => {
    writeRole(fx.builtinDir, "explore", "---\ndescription: Explore\n---\nBody");
    writeRole(join(fx.cwd, ".pi", "agents"), "projectrole", "---\ndescription: Project only\n---\nProject prompt");

    expect(resolveAgentRole(fx.cwd, "projectrole", true, fx.options).systemPrompt).toBe("Project prompt");
    expect(() => resolveAgentRole(fx.cwd, "projectrole", false, fx.options)).toThrow(
      /Unknown agent role "projectrole"/,
    );
    expect(listDiscoveredAgentNames(fx.cwd, false, fx.options)).toEqual(["explore"]);
  });

  it("passes the task through verbatim when a role carries no systemPrompt", () => {
    const task = "Review the uncommitted diff";
    expect(buildSubagentPrompt(task, {})).toBe(task);
    const withRole = buildSubagentPrompt(task, { systemPrompt: "Be concise." });
    expect(withRole).toBe("Be concise.\n\n---\n## Assigned Task\nReview the uncommitted diff");
  });

  it("builds the roster and active-role summary with accurate override attribution and trust gating", async () => {
    expect(ROSTER_SECTION).toBe("subagent-roles");
    writeRole(fx.builtinDir, "explore", "---\ndescription: Fast search.\ntools: read, grep\n---\nBuilt-in");
    writeRole(fx.builtinDir, "general", "---\ndescription: General work.\n---\n");
    // Sibling path that shares a string prefix with fx.builtinDir (".../builtin-agents-extra").
    const prefixSiblingDir = join(fx.root, "builtin-agents-extra");
    const overriddenExplore = writeRole(
      prefixSiblingDir,
      "explore",
      "---\nmodel: vendor/fast:HIGH\n---\n",
    );
    writeRole(
      join(fx.cwd, ".pi", "agents"),
      "db-sleuth",
      "---\ndescription: Database auditor.\n---\nBody.",
    );
    writeRole(
      join(fx.cwd, ".pi", "agents"),
      "bare-role",
      "---\n---\nBody only.",
    );
    const opts: RoleSearchOptions = {
      agentDir: fx.agentDir,
      builtinDir: fx.builtinDir,
      userAgentsDir: prefixSiblingDir,
    };

    const untrustedRoster = buildAgentRosterText(fx.cwd, false, opts);
    expect(untrustedRoster).toContain("- explore: Fast search.");
    expect(untrustedRoster).toContain("- general: General work.");
    expect(untrustedRoster).not.toContain("db-sleuth");
    expect(untrustedRoster).not.toContain("bare-role");

    const trustedRoster = buildAgentRosterText(fx.cwd, true, opts);
    expect(trustedRoster).toContain("- db-sleuth: Database auditor.");
    expect(trustedRoster).toContain("- bare-role: This subagent should only be called when explicitly requested.");

    const summary = describeActiveRolesForPrompt(fx.cwd, false, "parent/model:low", opts);
    expect(summary).toContain(`- explore (built-in overridden by ${overriddenExplore}, model=vendor/fast:HIGH, thinking=high, tools=read,grep, maxTurns=none, timeoutMs=none)`);
    expect(summary).toContain("- general (built-in default, model=inherit, thinking=inherit, tools=inherit, maxTurns=none, timeoutMs=none)");

    const messages: string[] = [];
    const pi = { sendUserMessage: (content: string) => messages.push(content) };
    await runSubagentConfigCommand(
      pi,
      "change explore model to haiku",
      { cwd: fx.cwd, isProjectTrusted: () => false, model: { provider: "parent", id: "model" } },
      opts,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(SUBAGENT_GUIDE_PROMPT);
    expect(messages[0]).toContain("Current roles:");
    expect(messages[0]).toContain(`built-in overridden by ${overriddenExplore}`);
    expect(messages[0]).not.toContain("db-sleuth");
    expect(messages[0]).toContain("User request: change explore model to haiku");

    // Empty roles case still renders cleanly.
    const emptyRoot = mkdtempSync(join(tmpdir(), "subagent-roles-empty-"));
    try {
      const emptySummary = describeActiveRolesForPrompt(emptyRoot, false, undefined, {
        agentDir: join(emptyRoot, "agent"),
        builtinDir: join(emptyRoot, "builtin"),
        userAgentsDir: join(emptyRoot, "user"),
      });
      expect(emptySummary).toBe("(none)");
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it("tells /subagent-config's agent to answer without tools when idle and to touch only the named fields", async () => {
    const messages: string[] = [];
    const pi = { sendUserMessage: (content: string) => messages.push(content) };
    const opts: RoleSearchOptions = { agentDir: fx.agentDir, builtinDir: fx.builtinDir, userAgentsDir: join(fx.cwd, "no-user-agents") };
    await runSubagentConfigCommand(pi, "", { cwd: fx.cwd, isProjectTrusted: () => false }, opts);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("do not call any tool");
    expect(messages[0]).toContain("Change only the fields the user named");
    expect(messages[0]).not.toContain("User request:");
  });

  it("keeps /subagent-config thinking labels and resolveRunConfig aligned across suffixes and invalid levels", () => {
    writeRole(fx.builtinDir, "suffixed", "---\nmodel: vendor/fast:HIGH\n---\n");
    writeRole(fx.builtinDir, "invalid-level", "---\nmodel: vendor/other\nthinking: bogus\n---\n");
    writeRole(fx.builtinDir, "same-model", "---\nmodel: parent/model:medium\n---\n");

    const summary = describeActiveRolesForPrompt(fx.cwd, false, "parent/model:low", fx.options);
    expect(summary).toContain("- suffixed (built-in default, model=vendor/fast:HIGH, thinking=high,");
    expect(summary).toContain("- invalid-level (built-in default, model=vendor/other, thinking=child default,");
    expect(summary).toContain("- same-model (built-in default, model=parent/model:medium, thinking=medium,");

    const suffixedRun = resolveRunConfig(
      {},
      resolveAgentRole(fx.cwd, "suffixed", false, fx.options),
      "low",
      "parent/model",
    );
    expect(suffixedRun.model).toBe("vendor/fast:high");
    expect(suffixedRun.thinking).toBe("high");

    const invalidRun = resolveRunConfig(
      {},
      resolveAgentRole(fx.cwd, "invalid-level", false, fx.options),
      "low",
      "parent/model",
    );
    expect(invalidRun.model).toBe("vendor/other");
    expect(invalidRun.thinking).toBeUndefined();

    const sameModelRun = resolveRunConfig(
      {},
      resolveAgentRole(fx.cwd, "same-model", false, fx.options),
      "low",
      "parent/model",
    );
    expect(sameModelRun.model).toBe("parent/model:medium");
    expect(sameModelRun.thinking).toBe("medium");
  });
});

describe("isCodemodeActive", () => {
  it("prioritizes dynamic active tools over static settings and falls back cleanly", () => {
    expect(isCodemodeActive({
      getActiveTools: () => ["codemode", "read"],
      getSettings: () => ({ codemode: { mode: "off" } }),
    })).toBe(true);
    expect(isCodemodeActive({
      getActiveTools: () => ["read", "bash"],
      getSettings: () => ({ codemode: { mode: "only" } }),
    })).toBe(false);
    expect(isCodemodeActive({ getSettings: () => ({ codemode: { mode: "only" } }) })).toBe(true);
    expect(isCodemodeActive({ getSettings: () => ({ defaultTools: ["+codemode"] }) })).toBe(true);
    expect(isCodemodeActive({ getSettings: () => ({ defaultTools: ["codemode", "read"] }) })).toBe(true);
    expect(isCodemodeActive({ getSettings: () => ({ defaultTools: ["read", "bash"] }) })).toBe(false);
    expect(isCodemodeActive({
      getActiveTools: () => {
        throw new Error("unavailable");
      },
    })).toBe(false);
    expect(isCodemodeActive({
      getSettings: () => {
        throw new Error("settings unavailable");
      },
    })).toBe(false);
    expect(isCodemodeActive(undefined)).toBe(false);
    expect(isCodemodeActive({})).toBe(false);
  });
});

describe("resolveRunConfig", () => {
  it("inherits parent thinking (including off) only when the base model matches", () => {
    for (const level of ["minimal", "medium", "max", "off"]) {
      const cfg = resolveRunConfig({}, {}, level, "p/m");
      expect(cfg.thinking).toBe(level);
      expect(cfg.model).toBe(`p/m:${level}`);
    }

    const differentModel = resolveRunConfig({}, { model: "deepseek/flash" }, "high", "anthropic/main", false);
    expect(differentModel.model).toBe("deepseek/flash");
    expect(differentModel.thinking).toBeUndefined();

    const sameBaseWithSuffix = resolveRunConfig({}, { model: "anthropic/main" }, "high", "anthropic/main:low", false);
    expect(sameBaseWithSuffix.model).toBe("anthropic/main:high");
    expect(sameBaseWithSuffix.thinking).toBe("high");

    const explicitRoleThinking = resolveRunConfig(
      {},
      { model: "deepseek/flash", thinking: "low" },
      "high",
      "anthropic/main",
      false,
    );
    expect(explicitRoleThinking.model).toBe("deepseek/flash:low");
    expect(explicitRoleThinking.thinking).toBe("low");
  });

  it("prepends codemode without duplicating or altering empty/omitted role tool lists", () => {
    expect(resolveRunConfig({}, { tools: ["read", "grep"] }, undefined, undefined, true).tools).toEqual([
      "codemode",
      "read",
      "grep",
    ]);
    expect(resolveRunConfig({}, { tools: ["read", "bash"] }, undefined, undefined, true).tools).toEqual([
      "codemode",
      "read",
      "bash",
    ]);
    expect(resolveRunConfig({}, { tools: ["codemode", "read"] }, undefined, undefined, true).tools).toEqual([
      "codemode",
      "read",
    ]);
    expect(resolveRunConfig({}, { tools: [] }, undefined, undefined, true).tools).toEqual([]);
    expect(resolveRunConfig({}, {}, undefined, undefined, true).tools).toBeUndefined();
    expect(resolveRunConfig({}, { tools: ["read"] }, undefined, undefined, false).tools).toEqual(["read"]);
  });

  it("resolves ADR 0002/0007 role-only budgets, stallTimeoutMs: 0 opt-out, and MAX_TIMER_MS clamping", () => {
    expect(DEFAULT_STALL_TIMEOUT_MS).toBe(10 * 60 * 1000);
    expect(MAX_TIMER_MS).toBe(2_147_483_647);

    const defaults = resolveRunConfig({}, {});
    expect(defaults.maxTurns).toBeUndefined();
    expect(defaults.timeoutMs).toBeUndefined();
    expect(defaults.stallTimeoutMs).toBe(DEFAULT_STALL_TIMEOUT_MS);

    const roleBudgets = resolveRunConfig({}, { maxTurns: 150, timeoutMs: 3_600_000, stallTimeoutMs: 0 });
    expect(roleBudgets.maxTurns).toBe(150);
    expect(roleBudgets.timeoutMs).toBe(3_600_000);
    expect(roleBudgets.stallTimeoutMs).toBe(0);

    const perCallIgnored = resolveRunConfig(
      { maxTurns: 200, timeoutMs: 900_000, stallTimeoutMs: 5_000, tools: ["read"] } as unknown as Parameters<typeof resolveRunConfig>[0],
      { maxTurns: 150, timeoutMs: 3_600_000, stallTimeoutMs: 0, tools: ["grep"] },
    );
    expect(perCallIgnored.maxTurns).toBe(150);
    expect(perCallIgnored.timeoutMs).toBe(3_600_000);
    expect(perCallIgnored.stallTimeoutMs).toBe(0);
    expect(perCallIgnored.tools).toEqual(["grep"]);

    const invalidIgnored = resolveRunConfig(
      {},
      { maxTurns: -3, timeoutMs: 0, stallTimeoutMs: -5 },
    );
    expect(invalidIgnored.maxTurns).toBeUndefined();
    expect(invalidIgnored.timeoutMs).toBeUndefined();
    expect(invalidIgnored.stallTimeoutMs).toBe(DEFAULT_STALL_TIMEOUT_MS);

    const clamped = resolveRunConfig({}, { timeoutMs: 1e15, stallTimeoutMs: 1e15 });
    expect(clamped.timeoutMs).toBe(MAX_TIMER_MS);
    expect(clamped.stallTimeoutMs).toBe(MAX_TIMER_MS);
  });

  it("names only fresh child sessions and resolves cwd", () => {
    const fresh = resolveRunConfig({ description: "fresh child", cwd: "child-dir" }, {});
    expect(fresh.name).toBe("fresh child");
    expect(fresh.cwd).toBe(resolve("child-dir"));

    const continued = resolveRunConfig({ description: "continued child", continueSession: "sub_123" }, {});
    expect(continued.name).toBeUndefined();
    expect(continued.continueSession).toBe("sub_123");
  });
});
