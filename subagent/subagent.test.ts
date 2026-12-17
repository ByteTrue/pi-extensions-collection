import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);
import subagentExtension from "./subagent.js";
import {
  parseJsonEvent,
  applyEvent,
  resolveRunCfg,
  isCodemodeActive,
  buildPiArgs,
  buildChildEnv,
  acquireSubagentSession,
  parseAgentFile,
  findAgentDefinition,
  DEFAULT_STALL_TIMEOUT_MS,
  resolveAgentRole,
  runSubagent,
  buildAgentRosterText,
  buildSubagentPrompt,
  resolvePiCli,
  runPi,
  normalizeTask,
  SubagentTaskManager,
  toMessageDetails,
  toSummaryDetails,
  subagentManager,
  describeTask,
  formatSubagentStatus,
  formatSubagentTaskStatus,
  sessionLogPath,
  type ProgressDetails,
  type RunState,
  type JsonObject,
  type SubagentInput,
  type SubagentTaskRecord,
} from "./subagent.js";

import { writeFileSync, unlinkSync, mkdirSync, existsSync, rmSync, readFileSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { fakePiScript } from "./test-helpers/fake-pi.js";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";

// The global settings layer is the user's real ~/.pi/agent/settings.json unless
// PI_CODING_AGENT_DIR points elsewhere. Every test runs against an empty temp
// agent dir so a developer's live config can never leak into assertions —
// without this, a test that reads the global layer passes or fails by machine.
const ORIGINAL_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
let hermeticAgentDir: string;

beforeEach(() => {
  hermeticAgentDir = join(tmpdir(), `subagent-global-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(hermeticAgentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = hermeticAgentDir;
});

afterEach(() => {
  if (ORIGINAL_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = ORIGINAL_AGENT_DIR;
  rmSync(hermeticAgentDir, { recursive: true, force: true });
});

describe("subagent unit tests", () => {
  it("parses json events correctly", () => {
    const raw = '{"type":"agent_start"}';
    const evt = parseJsonEvent(raw);
    expect(evt).toEqual({ type: "agent_start" });

    const invalid = "some log line without json";
    expect(parseJsonEvent(invalid)).toBeNull();
  });

  it("applies streaming events to RunState", () => {
    const state: RunState = {
      id: "test-1",
      agent: "tester",
      prompt: "do something",
      sessionId: "session-1",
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
    };

    // agent_start
    applyEvent(state, { type: "agent_start" });
    expect(state.status).toBe("running");
    expect(state.startedAt).toBeDefined();

    // message_update thinking_delta
    applyEvent(state, {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "Thinking about plan..." },
    });
    expect(state.thinkingTail).toBe("Thinking about plan...");

    // message_update text_delta
    applyEvent(state, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hello world" },
    });
    expect(state.textTail).toBe("Hello world");

    // tool_execution_start
    applyEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call_1",
      toolName: "read",
      args: { path: "src/index.ts" },
    });
    expect(state.tools.length).toBe(1);
    expect(state.tools[0]?.name).toBe("read");
    expect(state.tools[0]?.status).toBe("running");

    // tool_execution_end
    applyEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call_1",
      isError: false,
    });
    expect(state.tools[0]?.status).toBe("succeeded");

    // message_end
    applyEvent(state, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Final answer" }],
        usage: { input: 100, output: 50, cost: { total: 0.002 }, totalTokens: 150 },
        model: "gpt-4o",
      },
    });
    expect(state.finalText).toBe("Final answer");
    expect(state.usage.input).toBe(100);
    expect(state.usage.output).toBe(50);
    expect(state.usage.cost).toBe(0.002);
    expect(state.usage.turns).toBe(1);

    // agent_end can be followed by an automatic retry; only process close settles.
    applyEvent(state, { type: "agent_end" });
    expect(state.status).toBe("running");
    expect(state.finishedAt).toBeUndefined();
  });

  it("resolves user-configured agent model and thinking", () => {
    const cfg = resolveRunCfg(
      { tools: ["read", "grep"] },
      { model: "openai/gpt-4o", thinking: "high" },
      "medium",
      "inherited-model",
    );
    expect(cfg.model).toBe("openai/gpt-4o:high");
    expect(cfg.thinking).toBe("high");
    expect(cfg.tools).toEqual(["read", "grep"]);

    const args = buildPiArgs(cfg);
    expect(args).toContain("--mode");
    expect(args).toContain("rpc");
    expect(args).not.toContain("json");
    expect(args).not.toContain("-p");
    expect(args).toContain("--model");
    expect(args).toContain("openai/gpt-4o:high");
    expect(args).toContain("--tools");
    expect(args).toContain("read,grep");
  });

  it("prepends codemode to tools when inheritCodemode is true", () => {
    // 1. Explicit tools allowlist with inheritCodemode=true
    const explicitCfg = resolveRunCfg(
      { tools: ["read", "grep", "find"] },
      {},
      undefined,
      undefined,
      true,
    );
    expect(explicitCfg.tools).toEqual(["codemode", "read", "grep", "find"]);
    expect(buildPiArgs(explicitCfg)).toContain("codemode,read,grep,find");

    // 2. Role-defined tools (the explore agent) with inheritCodemode=true
    const exploreDef = findAgentDefinition(process.cwd(), "explore");
    const exploreCfg = resolveRunCfg(
      { agent: "explore" },
      exploreDef.config,
      undefined,
      undefined,
      true,
    );
    expect(exploreCfg.tools).toEqual(["codemode", "read", "bash", "grep", "find", "ls"]);
    expect(buildPiArgs(exploreCfg)).toContain("codemode,read,bash,grep,find,ls");

    // 3. Already contains codemode: no duplicates
    const alreadyCodemodeCfg = resolveRunCfg(
      { tools: ["codemode", "read"] },
      {},
      undefined,
      undefined,
      true,
    );
    expect(alreadyCodemodeCfg.tools).toEqual(["codemode", "read"]);

    // 4. Omitted agent (no tools specified): tools remains undefined
    const defaultCfg = resolveRunCfg(
      {},
      {},
      undefined,
      undefined,
      true,
    );
    expect(defaultCfg.tools).toBeUndefined();
    expect(buildPiArgs(defaultCfg)).not.toContain("--tools");
    expect(buildPiArgs(defaultCfg)).not.toContain("--no-tools");

    // 5. inheritCodemode=false: unchanged
    const unchangedCfg = resolveRunCfg(
      { tools: ["read", "grep"] },
      {},
      undefined,
      undefined,
      false,
    );
    expect(unchangedCfg.tools).toEqual(["read", "grep"]);
  });

  it("inherits the parent's thinking level only with the parent's model", () => {
    const inherited = resolveRunCfg({}, {}, "high", "anthropic/some-model", false);
    expect(inherited.model).toBe("anthropic/some-model:high");
    expect(inherited.thinking).toBe("high");

    // A role that names its own model is a different model: the parent's level was tuned
    // for a different one, so it is not carried across. The child uses its own default.
    const overridden = resolveRunCfg({}, { model: "deepseek/deepseek-flash" }, "high", "anthropic/some-model", false);
    expect(overridden.model).toBe("deepseek/deepseek-flash");
    expect(overridden.thinking).toBeUndefined();

    // Naming the parent's own model is not a different model: the parent's level is exactly the
    // level tuned for it, so it still applies.
    const same = resolveRunCfg({}, { model: "anthropic/some-model" }, "high", "anthropic/some-model", false);
    expect(same.model).toBe("anthropic/some-model:high");

    // A role may still ask for a level explicitly, on its own model.
    const explicit = resolveRunCfg({}, { model: "deepseek/deepseek-flash", thinking: "low" }, "high", "anthropic/some-model", false);
    expect(explicit.model).toBe("deepseek/deepseek-flash:low");
  });

  it("evaluates isCodemodeActive accurately across dynamic and static conditions", () => {
    // 1. Dynamic active tools takes precedence: true when active includes codemode
    expect(isCodemodeActive({
      getActiveTools: () => ["codemode", "read"],
      getSettings: () => ({ codemode: { mode: "off" } }),
    })).toBe(true);

    // 2. Dynamic active tools takes precedence: false when active excludes codemode even if mode=only
    expect(isCodemodeActive({
      getActiveTools: () => ["read", "bash"],
      getSettings: () => ({ codemode: { mode: "only" } }),
    })).toBe(false);

    // 3. getActiveTools unavailable: falls back to settings codemode.mode="only"
    expect(isCodemodeActive({
      getSettings: () => ({ codemode: { mode: "only" } }),
    })).toBe(true);

    // 4. getActiveTools unavailable: falls back to defaultTools with "+codemode" or "codemode"
    expect(isCodemodeActive({
      getSettings: () => ({ defaultTools: ["+codemode"] }),
    })).toBe(true);
    expect(isCodemodeActive({
      getSettings: () => ({ defaultTools: ["codemode", "read"] }),
    })).toBe(true);

    // 5. neither active nor configured: false
    expect(isCodemodeActive({
      getSettings: () => ({ defaultTools: ["read", "bash"] }),
    })).toBe(false);
    expect(isCodemodeActive(undefined)).toBe(false);
    expect(isCodemodeActive({})).toBe(false);
  });

  it("builds session args for new session and resume", () => {
    const newSessionArgs = buildPiArgs({ sessionId: "sub_123" });
    expect(newSessionArgs).toContain("--session-id");
    expect(newSessionArgs).toContain("sub_123");
    expect(newSessionArgs).not.toContain("--no-session");

    const resumeSessionArgs = buildPiArgs({ resumeSession: "sub_123" });
    expect(resumeSessionArgs).toContain("--session");
    expect(resumeSessionArgs).toContain("sub_123");
  });

  it("ships exactly opencode's built-in subagent roles: general and explore", () => {
    // general mirrors opencode's general subagent: text copied from
    // packages/core/src/plugin/agent.ts:63, no system prompt, no tool
    // allowlist (it inherits pi's default set).
    const general = findAgentDefinition(process.cwd(), "general");
    expect(general.found).toBe(true);
    expect(general.config.description).toContain("General-purpose agent for researching complex questions");
    expect(general.config.systemPrompt).toBeUndefined();
    expect(general.config.tools).toBeUndefined();

    // explore mirrors opencode's explore subagent: its trigger sentence and its rules.
    // The rules keep opencode's order and content, restated without emphasis markers.
    const explore = findAgentDefinition(process.cwd(), "explore");
    expect(explore.found).toBe(true);
    expect(explore.config.systemPrompt).toContain("You are a file search specialist");
    expect(explore.config.description).toContain("Fast agent specialized for exploring codebases");
    expect(explore.config.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
    expect(explore.config.tools).not.toContain("edit");
    expect(explore.config.tools).not.toContain("write");

    // Nothing of our own ships on top: no reviewer, plan, or general-purpose.
    expect(findAgentDefinition(process.cwd(), "reviewer").found).toBe(false);
    expect(findAgentDefinition(process.cwd(), "plan").found).toBe(false);
    expect(findAgentDefinition(process.cwd(), "general-purpose").found).toBe(false);
  });


  it("clamps timeoutMs to the Node timer maximum", () => {
    const explore = resolveAgentRole(process.cwd(), "explore");
    const huge = resolveRunCfg({ timeoutMs: 1e15 }, explore);
    expect(huge.timeoutMs).toBe(2_147_483_647);
    const normal = resolveRunCfg({ timeoutMs: 1234 }, explore);
    expect(normal.timeoutMs).toBe(1234);
  });
  it("names only new child sessions, not continued ones", () => {
    const explore = resolveAgentRole(process.cwd(), "explore");
    const fresh = resolveRunCfg(
      { agent: "explore", description: "fresh child" },
      explore,
    );
    expect(fresh.name).toBe("fresh child");
    const resumed = resolveRunCfg(
      { agent: "explore", description: "continued child", continueSession: "sub_123" },
      explore,
    );
    expect(resumed.name).toBeUndefined();
  });

  it("keeps the issue 110 dispatch contract: role in, argv and prompt out", () => {
    const cwd = process.cwd();
    expect(() => resolveAgentRole(cwd, undefined)).toThrow(/required/);

    const explore = resolveAgentRole(cwd, "explore");
    const exploreRun = resolveRunCfg({ agent: "explore" }, explore);
    expect(exploreRun.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
    expect(buildPiArgs(exploreRun)).toContain("read,bash,grep,find,ls");
    expect(exploreRun.thinking).toBeUndefined();

    expect(() => resolveAgentRole(cwd, "plan")).toThrow(/explore/);
  });

  it("requires an agent role: no plain child (D8)", () => {
    expect(() => resolveAgentRole(process.cwd(), undefined)).toThrow(/'agent' is required/);
    expect(() => resolveAgentRole(process.cwd(), "   ")).toThrow(/'agent' is required/);
  });

  it("passes the task through verbatim when a role carries no prompt", () => {
    const task = "Review the uncommitted diff in packages/subagent";
    expect(buildSubagentPrompt(task, {})).toBe(task);
    const withRole = buildSubagentPrompt(task, resolveAgentRole(process.cwd(), "explore"));
    expect(withRole).toContain("## Assigned Task");
    expect(withRole.endsWith(task)).toBe(true);
  });

  it("builds the agent roster with trigger descriptions (issue 102)", () => {
    // Every built-in role renders name + trigger sentence.
    const roster = buildAgentRosterText(process.cwd());
    expect(roster).toContain("- general: General-purpose agent for researching complex questions");
    expect(roster).toContain("- explore: Fast agent specialized for exploring codebases");
    // Roles that were never re-added never reappear.
    expect(roster).not.toContain("- plan");
    expect(roster).not.toContain("- general-purpose");

    // Registration skips the entire project layer; a trusted session gets it live.
    const dir = join(tmpdir(), `subagent-roster-${Date.now()}`);
    mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "agents", "db-sleuth.md"),
      "---\ndescription: Database migration auditor. Use it to inspect schema drift.\n---\n\nBody.\n",
    );
    writeFileSync(
      join(dir, ".pi", "agents", "bare-role.md"),
      "---\n---\n\nBody only.\n",
    );
    try {
      expect(buildAgentRosterText(dir)).not.toContain("db-sleuth");
      expect(buildAgentRosterText(dir)).not.toContain("bare-role");
      const custom = buildAgentRosterText(dir, true);
      expect(custom).toContain("- db-sleuth: Database migration auditor");
      expect(custom).toContain("- bare-role");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a user agent document shadow a same-named built-in role", () => {
    const dir = join(tmpdir(), `subagent-agents-${Date.now()}`);
    mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "agents", "explore.md"),
      "---\nmodel: cheap/model\nthinking: low\ntools: read, grep\n---\n\nCustom explore prompt.\n",
    );
    try {
      const explore = findAgentDefinition(dir, "explore");
      expect(explore.found).toBe(true);
      expect(explore.config.model).toBe("cheap/model");
      expect(explore.config.thinking).toBe("low");
      expect(explore.config.tools).toEqual(["read", "grep"]);
      expect(explore.config.systemPrompt).toBe("Custom explore prompt.");

      // A role the package no longer ships stays unknown (issue 110).
      const plan = findAgentDefinition(dir, "plan");
      expect(plan.found).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inherits the parent session's thinking level, off included", () => {
    for (const level of ["minimal", "medium", "max", "off"]) {
      const cfg = resolveRunCfg({ agent: "explore" }, {}, level, "p/m");
      expect(cfg.thinking).toBe(level);
      expect(cfg.model).toBe(`p/m:${level}`);
      expect(buildPiArgs(cfg)).toContain(`p/m:${level}`);
    }
  });

  it("resolves model, thinking, and budgets from role document and call args", () => {
    const doc = {
      model: "vendor/role-model:high",
      tools: ["read", "grep", "find"],
      maxTurns: 150,
      timeoutMs: 3600000,
      stallTimeoutMs: 0,
    };

    const roleCfg = resolveRunCfg({ agent: "researcher" }, doc, "low", "parent-model");
    expect(roleCfg.model).toBe("vendor/role-model:high");
    expect(roleCfg.thinking).toBe("high");
    expect(roleCfg.tools).toEqual(["read", "grep", "find"]);
    expect(roleCfg.maxTurns).toBe(150);
    expect(roleCfg.timeoutMs).toBe(3600000);
    expect(roleCfg.stallTimeoutMs).toBe(0);

    const callOverride = resolveRunCfg(
      { agent: "researcher", maxTurns: 200, timeoutMs: 900000, stallTimeoutMs: 5000 },
      doc,
    );
    expect(callOverride.maxTurns).toBe(200);
    expect(callOverride.timeoutMs).toBe(900000);
    expect(callOverride.stallTimeoutMs).toBe(5000);
    // A negative or non-integer value is ignored: the role document's window applies.
    expect(resolveRunCfg({ agent: "researcher", stallTimeoutMs: -5 }, doc).stallTimeoutMs).toBe(0);

    const inheritCfg = resolveRunCfg({}, {}, "low", "parent-model");
    expect(inheritCfg.model).toBe("parent-model:low");
    expect(inheritCfg.thinking).toBe("low");
    expect(inheritCfg.maxTurns).toBeUndefined();
    expect(inheritCfg.timeoutMs).toBeUndefined();
    // The stall watchdog is the only default budget (ADR 0002): 10 minutes of silence.
    expect(inheritCfg.stallTimeoutMs).toBe(DEFAULT_STALL_TIMEOUT_MS);
    expect(DEFAULT_STALL_TIMEOUT_MS).toBe(10 * 60 * 1000);
    // No default budgets (ADR 0002): a role document or the call must opt in.
    expect(roleCfg.maxTurns).toBe(150);
    expect(resolveRunCfg({ agent: "explore", task: "x", description: "x" }, resolveAgentRole(process.cwd(), "explore")).maxTurns).toBeUndefined();
  });

  it("rejects non-positive and non-numeric budgets in documents and calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-budget-doc-"));
    const p = join(dir, "big.md");
    try {
      writeFileSync(p, "---\nmaxTurns: 0\ntimeoutMs: -5\nmodel: p/m\n---\nbody\n");
      const bad = parseAgentFile(p);
      expect(bad.maxTurns).toBeUndefined();
      expect(bad.timeoutMs).toBeUndefined();
      expect(bad.model).toBe("p/m");

      writeFileSync(p, "---\nmaxTurns: 220\ntimeoutMs: 3600000\n---\nbody\n");
      const good = parseAgentFile(p);
      expect(good.maxTurns).toBe(220);
      expect(good.timeoutMs).toBe(3600000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const zeroed = normalizeTask({ task: "x", agent: "explore", description: "x", timeoutMs: 0, maxTurns: -3 });
    expect(zeroed.timeoutMs).toBeUndefined();
    expect(zeroed.maxTurns).toBeUndefined();
    const cfg = resolveRunCfg(zeroed, resolveAgentRole(process.cwd(), "explore"));
    expect(cfg.maxTurns).toBeUndefined();
    expect(cfg.timeoutMs).toBeUndefined();
  });

  it("parses agent frontmatter markdown file", () => {
    const tmpFile = join(tmpdir(), `test-agent-${Date.now()}.md`);
    writeFileSync(
      tmpFile,
      `---
model: anthropic/claude-3-7-sonnet
thinking: high
tools: read, grep, find
---

You are an expert researcher. Read references carefully.
`,
    );

    try {
      const parsed = parseAgentFile(tmpFile);
      expect(parsed.model).toBe("anthropic/claude-3-7-sonnet");
      expect(parsed.thinking).toBe("high");
      expect(parsed.tools).toEqual(["read", "grep", "find"]);
      expect(parsed.systemPrompt).toContain("You are an expert researcher.");
    } finally {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    }
  });

  it("strips a BOM before slicing frontmatter without a trailing newline", () => {
    const path = join(hermeticAgentDir, "bom-agent.md");
    writeFileSync(path, "\uFEFF---\nmodel: vendor/model\n---");
    expect(parseAgentFile(path)).toEqual({ model: "vendor/model", systemPrompt: undefined });
  });

  it("sanitizes agent name against path traversal in findAgentDefinition", () => {
    const res = findAgentDefinition(process.cwd(), "../../etc/passwd");
    expect(res.found).toBe(false);
  });

  it("resolves a known role and rejects an unknown one with the available list (issue 097)", () => {
    expect(() => resolveAgentRole(process.cwd(), undefined)).toThrow(/'agent' is required/);
    expect(() => resolveAgentRole(process.cwd(), "   ")).toThrow(/'agent' is required/);
    expect(resolveAgentRole(process.cwd(), "explore").tools).toEqual(["read", "bash", "grep", "find", "ls"]);
    expect(() => resolveAgentRole(process.cwd(), "definitely-not-a-role")).toThrow(
      /Unknown agent role "definitely-not-a-role"/,
    );
    expect(() => resolveAgentRole(process.cwd(), "definitely-not-a-role")).toThrow(
      /Use one of the roles above/,
    );
    // A role that was never re-added is an unknown role the model gets told about.
    expect(() => resolveAgentRole(process.cwd(), "plan")).toThrow(
      /Unknown agent role "plan".*explore/,
    );
  });

  it("fails a subagent call with an unknown agent role before starting a task (issue 097)", async () => {
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool),
      });
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
    const execute = registered.get("subagent")!.execute as (
      id: string,
      input: unknown,
      signal: undefined,
      onUpdate: undefined,
      ctx: { sessionManager: { getSessionId: () => string } },
    ) => Promise<unknown>;
    await expect(
      execute("call_1", { task: "x", agent: "no-such-role", description: "x" }, undefined, undefined, {
        sessionManager: { getSessionId: () => "sess-err" },
      }),
    ).rejects.toThrow(/Unknown agent role "no-such-role"/);
  });

  it("gates project role documents behind ctx.isProjectTrusted at the tool entry (BYTE-5 #1)", async () => {
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    const projectDir = mkdtempSync(join(tmpdir(), "subagent-trust-"));
    mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(projectDir, ".pi", "agents", "projectrole.md"),
      "---\ndescription: Project-only role\n---\nProject role prompt\n",
    );
    expect(resolveAgentRole(projectDir, "projectrole", true).systemPrompt).toContain(
      "Project role prompt",
    );
    expect(() => resolveAgentRole(projectDir, "projectrole", false)).toThrow(
      /Unknown agent role "projectrole"/,
    );
    const ctxBase = { sessionManager: { getSessionId: () => "sess-trust" } };
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool),
      });
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
    const execute = registered.get("subagent")!.execute as (
      id: string,
      input: unknown,
      signal: undefined,
      onUpdate: undefined,
      ctx: Record<string, unknown>,
    ) => Promise<unknown>;

    const prevCwd = process.cwd();
    process.chdir(projectDir);
    try {
      await expect(
        execute("call_t1", { task: "x", agent: "projectrole", description: "x" }, undefined, undefined, {
          ...ctxBase,
          isProjectTrusted: () => false,
        }),
      ).rejects.toThrow(/Unknown agent role "projectrole"/);
      expect(subagentManager.list().some((t) => t.agent === "projectrole")).toBe(false);
    } finally {
      process.chdir(prevCwd);
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("normalizes a single task input and refuses fields it does not know (issue 095, ADR 0005)", () => {
    const item = normalizeTask({ task: "  test task  ", agent: " explore ", description: "  label  " });
    expect(item).toEqual({ task: "test task", agent: "explore", description: "label" });

    // model/thinking never pass through (082 invariant): not in SubagentInput, and
    // since ADR 0005 a model that sends them is told so instead of losing them silently.
    expect(() =>
      normalizeTask({
        task: "x",
        agent: "explore",
        description: "x",
        model: "gpt-5",
        thinking: "off",
      } as unknown as SubagentInput),
    ).toThrow(/Unknown parameters: model, thinking/);

    expect(() => normalizeTask({ task: "   ", agent: "explore", description: "x" })).toThrow(/No task specified/);
    expect(() => normalizeTask({ task: "x", description: "x" })).toThrow(/'agent' is required/);
    expect(() => normalizeTask({ task: "x", agent: "explore" })).toThrow(/'description' is required/);
  });

  it("manages subagent tasks lifecycle including running count and stop", async () => {
    const mgr = new SubagentTaskManager();
    let exitNotified = false;
    mgr.init((t: SubagentTaskRecord) => {
      if (t.id === "sub_1") exitNotified = true;
    });

    const controller = new AbortController();
    mgr.register({
      id: "sub_1",
      parentSessionId: "session_123",
      description: "testing task",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller,
      notifyOnExit: true,
      done: Promise.resolve(),
    });

    expect(mgr.getRunningCount("session_123")).toBe(1);

    const list = mgr.list("session_123");
    expect(list.length).toBe(1);
    expect(list[0]?.status).toBe("running");

    // Test stop
    const stopped = mgr.stop("sub_1");
    expect(stopped).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(mgr.getRunningCount("session_123")).toBe(0);

    // Complete notification
    mgr.complete("sub_1", "all good", false);
    expect(exitNotified).toBe(true);
    expect(list[0]?.status).toBe("succeeded");
    expect(list[0]?.output).toBe("all good");

    await mgr.clearSession("session_123");
    expect(mgr.list("session_123").length).toBe(0);
  });

  describe("resolvePiCli", () => {
    const originalArgvEntry = process.argv[1];
    const originalEnv = {
      PI_CLI_JS: process.env.PI_CLI_JS,
      PI_CODING_AGENT: process.env.PI_CODING_AGENT,
      PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
      PATH: process.env.PATH,
    };
    const originalBunDescriptor = Object.getOwnPropertyDescriptor(process.versions, "bun");
    let dir: string;

    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "subagent-cli-")));
      process.argv[1] = join(dir, "missing.js");
      process.env.PI_PACKAGE_DIR = join(dir, "empty-pi-package");
      delete process.env.PI_CLI_JS;
      delete process.env.PI_CODING_AGENT;
    });

    afterEach(() => {
      if (originalArgvEntry === undefined) process.argv.splice(1, 1);
      else process.argv[1] = originalArgvEntry;
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (originalBunDescriptor) Object.defineProperty(process.versions, "bun", originalBunDescriptor);
      else Reflect.deleteProperty(process.versions, "bun");
      rmSync(dir, { recursive: true, force: true });
    });

    function makeEntry(...segments: string[]): string {
      const path = join(dir, ...segments);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
      return path;
    }

    function makePiPackage(rootRel: string[], binRel = "dist/bundle/cli.js"): { pkgRoot: string; cliPath: string } {
      const pkgRoot = join(dir, ...rootRel);
      const cliPath = join(pkgRoot, binRel);
      mkdirSync(dirname(cliPath), { recursive: true });
      writeFileSync(cliPath, "");
      writeFileSync(
        join(pkgRoot, "package.json"),
        JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: binRel } }),
      );
      return { pkgRoot, cliPath };
    }

    it("resolves pi cli override first and rejects a missing override", () => {
      process.argv[1] = makeEntry("resources", "pi-runtime", "dist", "cli.js");
      const override = makeEntry("override", "cli.cjs");
      process.env.PI_CLI_JS = override;
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [override] });

      const missing = join(dir, "missing-override.js");
      process.env.PI_CLI_JS = missing;
      expect(() => resolvePiCli()).toThrow(`PI_CLI_JS missing: ${missing}`);
    });

    it("resolves pi cli from embedded and npm layouts without using PATH", () => {
      const globalBin = dirname(makeEntry("global-bin", "pi"));
      process.env.PATH = globalBin;
      const entries = [
        makeEntry("resources", "pi-runtime", "dist", "cli.js"),
        makeEntry("node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
      ];
      for (const entry of entries) {
        process.argv[1] = entry;
        expect(resolvePiCli()).toEqual({ command: process.execPath, args: [entry] });
      }
    });

    it("resolves pi cli when process.argv[1] is a .bin/pi symlink", (context) => {
      const { cliPath } = makePiPackage(["release", "node_modules", "@earendil-works", "pi-coding-agent"]);
      const binDir = join(dir, "release", "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      const binLink = join(binDir, "pi");
      try {
        symlinkSync(cliPath, binLink);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === "win32" && ["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(code ?? "")) {
          context.skip(`Windows cannot create file symlinks (${code}); enable Developer Mode or grant symlink privileges`);
          return;
        }
        throw error;
      }

      process.argv[1] = binLink;
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [cliPath] });

    });

    it("resolves pi cli when process.argv[1] is rpc-entry.js", () => {
      const { pkgRoot, cliPath } = makePiPackage(["release", "node_modules", "@earendil-works", "pi-coding-agent"]);
      const rpcEntry = join(pkgRoot, "dist", "bundle", "rpc-entry.js");
      writeFileSync(rpcEntry, "");
      process.argv[1] = rpcEntry;
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [cliPath] });
    });

    it("falls back to the loaded Pi SDK package in embedded SDK hosts", () => {
      const { pkgRoot, cliPath } = makePiPackage(["sdk-host", "node_modules", "@earendil-works", "pi-coding-agent"]);
      process.env.PI_PACKAGE_DIR = pkgRoot;

      // Host process started via its own non-Pi JS script (e.g. custom daemon)
      process.argv[1] = makeEntry("host", "daemon.js");
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [cliPath] });

      // Host process with no argv[1]
      process.argv.splice(1, 1);
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [cliPath] });
    });

    it("resolves pi cli from a self-contained executable", () => {
      process.argv[1] = process.execPath;
      process.env.PI_CODING_AGENT = "true";
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [] });
    });

    it("resolves pi cli from a Bun compiled executable", () => {
      Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.0.0" });
      process.env.PI_CODING_AGENT = "true";
      expect(resolvePiCli()).toEqual({ command: process.execPath, args: [] });
    });

    it("resolves pi cli failure with an actionable error", () => {
      process.argv[1] = makeEntry("entry-not-js");
      expect(() => resolvePiCli()).toThrow(
        "Cannot resolve Pi CLI entry from the current process; set PI_CLI_JS to the Pi cli.js path",
      );
    });
  });

  it("strips live objects from exit-message details so structuredClone cannot throw", () => {
    const task: SubagentTaskRecord = {
      id: "sub_1",
      parentSessionId: "session_123",
      description: "audit task",
      agent: "scout",
      status: "succeeded",
      output: "done",
      startedAt: 1,
      finishedAt: 2,
      controller: new AbortController(),
      notifyOnExit: true,
      done: new Promise(() => {}),
      progress: { kind: "subagent-progress", agent: "scout", startedAt: 1, updatedAt: 2, final: true, runs: [] },
    };

    const details = toMessageDetails(task);
    // Direct snapshot assertions:
    expect(details).not.toHaveProperty("controller");
    expect(details).not.toHaveProperty("done");
    expect(details).not.toHaveProperty("notifyOnExit");
    expect(details).not.toHaveProperty("progress");
    expect(details.id).toBe("sub_1");
    expect(details.status).toBe("succeeded");

    // The real contract: what lands in sendMessage details must survive
    // pi core's structuredClone(messages) before every LLM call.
    expect(() => structuredClone(details)).not.toThrow();
    expect(() => structuredClone([task])).toThrow(); // the bug we just fixed
  });

  it("hoists the child session pointer to top-level details without exposing progress (issue 115)", () => {
    const task: SubagentTaskRecord = {
      id: "sub_2",
      parentSessionId: "session_123",
      description: "audit task",
      status: "succeeded",
      output: "done",
      startedAt: 1,
      finishedAt: 2,
      controller: new AbortController(),
      notifyOnExit: true,
      done: new Promise(() => {}),
      progress: {
        kind: "subagent-progress",
        agent: "subagent",
        startedAt: 1,
        updatedAt: 2,
        final: true,
        runs: [
          {
            id: "sub_child",
            agent: "subagent",
            prompt: "audit",
            sessionId: "sub_child",
            cwd: "/tmp/work",
            status: "succeeded",
            finalText: "done",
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
          },
        ],
      },
    };

    const details = toMessageDetails(task);
    expect(details.sessionId).toBe("sub_child");
    expect(details.cwd).toBe("/tmp/work");
    // No PI_CODING_AGENT_DIR sessions dir exists for /tmp/work here: the key is
    // omitted, never a wrong or thrown value.
    expect(details).not.toHaveProperty("sessionFile");
    expect(details).not.toHaveProperty("progress");
    expect(() => structuredClone(details)).not.toThrow();
  });

  it("omits the pointer keys entirely when the task has no progress run", () => {
    const task: SubagentTaskRecord = {
      id: "sub_3",
      parentSessionId: "session_123",
      description: "audit task",
      status: "failed",
      output: "boom",
      startedAt: 1,
      finishedAt: 2,
      controller: new AbortController(),
      notifyOnExit: true,
    };
    const details = toMessageDetails(task);
    expect(details).not.toHaveProperty("sessionId");
    expect(details).not.toHaveProperty("cwd");
    expect(details).not.toHaveProperty("sessionFile");
  });

  it("exposes a flat single-task schema with no model/thinking controls (issue 095)", () => {
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => {
          registered.set(String(tool.name), tool);
        },
      });
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }

    // All four tools registered; assertions below target the main subagent tool.
    expect([...registered.keys()].sort()).toEqual(["subagent", "subagent_status", "subagent_steer", "subagent_stop"]);
    const main = registered.get("subagent")!;
    const parameters = main.parameters as JsonObject;
    const props = parameters.properties as JsonObject;
    // Flat single-task surface: task required; batch/chain gone (issue 095).
    expect(props).toHaveProperty("task");
    expect(props).toHaveProperty("agent");
    expect(parameters.required).toEqual(["task", "agent", "description"]);
    expect(props).not.toHaveProperty("tasks");
    expect(props).not.toHaveProperty("chain");
    expect(props).not.toHaveProperty("mode");
    expect(props).not.toHaveProperty("prompts");
    expect(props).not.toHaveProperty("model");
    expect(props).not.toHaveProperty("thinking");
    // Pure background (issue 088): there is no foreground mode to opt out of.
    expect(props).not.toHaveProperty("async");
    expect(registered).not.toHaveProperty("renderResult");

    // The agent requirement must stay visible on every model-facing surface,
    // and the model must see the actual role choices with their trigger
    // descriptions (issues 105, 102; D8 removed the plain-child path).
    expect(String(main.description)).toContain("'agent' is required");
    expect(String(main.description)).not.toContain("Omit 'agent' for a plain child");
    const guidelines = (main.promptGuidelines as string[]).join("\n");
    // When delegation pays, not a standing mandate: the mandate fired on work with no
    // separable piece, and the roster's trigger sentences are the real routing signal.
    expect(guidelines).toContain("Use subagent when the job is self-contained");
    expect(guidelines).not.toContain("Delegate any self-contained job");
    expect(guidelines).not.toContain("Omit 'agent' for a plain child");
    expect(guidelines).toContain("Pass 'description'");
    const agentParam = props.agent as JsonObject;
    expect(String(agentParam.description)).toContain("Required agent role");
    expect(String(agentParam.description)).not.toContain("Omit it for a plain child");
    // The roster left the description for a system-prompt section: one authoritative
    // copy per session, project roles included, in place of a static list built with
    // project roles excluded. The description points at it instead of shadowing it.
    expect(String(main.description)).not.toContain("- general:");
    expect(String(main.description)).not.toContain("- explore:");
    expect(String(main.description)).toContain("system prompt");
    // The result is not always inline: past RESULT_FILE_CHAR_THRESHOLD the notice body is a
    // path (run-lifecycle.test.ts), so the description must not promise a whole report.
    expect(String(main.description)).toContain("arrives as a path");
    // Both role trees, because global roles do not live under .pi/agents/.
    expect(String(main.description)).toContain("~/.pi/agent/agents/");
    // The exact-match threshold and self-deprecating "lowest thinking" wording
    // from 096/100 are gone (issue 102).
    expect(String(main.description)).not.toContain("matches the job exactly");
    expect(String(main.promptSnippet)).not.toContain("lowest thinking");
    expect(String(agentParam.description)).not.toContain("lowest thinking");
  });

  it("patches the roster into a system-prompt section rather than replacing the prompt", () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => {
          registered.set(String(tool.name), tool);
        },
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(event, handler);
        },
      } as unknown as Parameters<typeof subagentExtension>[0]);
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }

    const options: { systemPrompt: string; sections: Record<string, string> } = { systemPrompt: "BASE", sections: {} };
    const returned = handlers.get("before_agent_start")?.(
      { systemPromptOptions: options },
      { cwd: process.cwd(), isProjectTrusted: () => false },
    );

    // A returned systemPrompt replaces the whole prompt and costs the cached prefix;
    // mutating one section lets Pi patch just that section.
    expect(returned).toBeUndefined();
    expect(options.systemPrompt).toBe("BASE");
    expect(options.sections["subagent-roles"]).toContain("- explore: Fast agent specialized for exploring codebases");
    expect(options.sections["subagent-roles"]).toContain("- general: General-purpose agent");
    // One authority only: the description must not carry a second, project-blind copy.
    expect(String(registered.get("subagent")!.description)).not.toContain("- explore:");
  });

  it("formats the footer from the oldest running task and clears when idle", () => {
    const base = {
      parentSessionId: "s",
      output: "",
      controller: new AbortController(),
      notifyOnExit: true,
    };
    const tasks: SubagentTaskRecord[] = [
      { ...base, id: "a", description: "x", status: "succeeded", startedAt: 0 },
      { ...base, id: "b", description: "y", agent: "explore", status: "running", startedAt: 10_000 },
      { ...base, id: "c", description: "z", status: "running", startedAt: 70_000 },
    ];
    expect(formatSubagentStatus(tasks, 100_000)).toBe("sub:2 · explore 1m30s · subagent 30s");
    expect(formatSubagentStatus(tasks.filter((t) => t.status !== "running"), 100_000)).toBeUndefined();
  });

  it("caps the footer at 3 tasks with a +N more suffix", () => {
    const base = {
      parentSessionId: "s",
      output: "",
      controller: new AbortController(),
      notifyOnExit: true,
    };
    const running = (id: string, agent: string | undefined, startedAt: number): SubagentTaskRecord => ({
      ...base,
      id,
      description: id,
      agent,
      status: "running",
      startedAt,
    });
    const tasks = [
      running("a", "scout", 99_000),
      running("b", "explore", 98_000),
      running("c", undefined, 97_000),
      running("d", "researcher", 96_000),
    ];
    // Oldest first; the 4th collapses into +1 more.
    expect(formatSubagentStatus(tasks, 100_000)).toBe("sub:4 · researcher 4s · subagent 3s · explore 2s · +1 more");
  });

  it("stores streamed progress on the running record and stops after completion", () => {
    const mgr = new SubagentTaskManager();
    let changes = 0;
    mgr.init(() => {}, () => changes++);
    mgr.register({
      id: "p",
      parentSessionId: "s",
      description: "d",
      status: "running",
      output: "",
      startedAt: 0,
      controller: new AbortController(),
      notifyOnExit: false,
    });
    const progress: ProgressDetails = { kind: "subagent-progress", agent: "scout", startedAt: 0, updatedAt: 1, final: false, runs: [] };
    mgr.setProgress("p", progress);
    expect(mgr.get("p")?.progress).toBe(progress);
    expect(changes).toBe(2);
    mgr.complete("p", "ok", false);
    mgr.setProgress("p", { ...progress, updatedAt: 2 });
    expect(mgr.get("p")?.progress?.updatedAt).toBe(1);
  });

  it("shares task data across manager instances so a /reload keeps tasks but gets current methods", () => {
    // Simulates two module evaluations pinning the same Map (issue 088 regression).
    const shared = new Map<string, SubagentTaskRecord>();
    const first = new SubagentTaskManager(shared);
    first.register({
      id: "r",
      parentSessionId: "s",
      description: "d",
      status: "running",
      output: "",
      startedAt: 0,
      controller: new AbortController(),
      notifyOnExit: false,
    });
    const second = new SubagentTaskManager(shared);
    expect(second.get("r")?.status).toBe("running");
    expect(typeof second.setProgress).toBe("function");
    second.stop("r");
    expect(first.get("r")?.status).toBe("cancelled");
  });

  it("locates the child's persisted session log under the encoded-cwd sessions dir", () => {
    const agentDir = join(tmpdir(), `subagent-agent-${Date.now()}`);
    const cwd = join(tmpdir(), `subagent-cwd ${Date.now()}`);
    // Mirror pi's getDefaultSessionDirPath encoding (not exported by pi), with
    // resolve() first: on Windows a POSIX-style path resolves to a drive path.
    const safe = `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
    const dir = join(agentDir, "sessions", safe);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_sub_abc.jsonl"), "");
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      expect(sessionLogPath({ cwd, sessionId: "sub_abc" })).toBe(join(dir, "2026-01-01T00-00-00-000Z_sub_abc.jsonl"));
      expect(sessionLogPath({ cwd, sessionId: "sub_missing" })).toBeUndefined();
      expect(sessionLogPath({ sessionId: "sub_abc" })).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("describes a task with the short label (no ANSI)", () => {
    expect(
      describeTask({ task: "  Review\n  the diff  ", description: "Review the diff", agent: "explore" }),
    ).toBe("Review the diff");
    // Older/partial callers without a label still get a one-line task.
    expect(describeTask({ task: "Just a task", description: "", agent: "explore" })).toBe(
      "Just a task",
    );
  });

  it("formats subagent_status output per state and hides output text (issue 095)", () => {
    const base = {
      id: "sub_x",
      parentSessionId: "s",
      description: "explore: Review the diff",
      agent: "explore",
      controller: new AbortController(),
      notifyOnExit: false,
    };
    const run: RunState = {
      id: "run-1",
      agent: "explore",
      prompt: "review",
      sessionId: "sub_x",
      status: "running",
      startedAt: 0,
      finalText: "",
      textTail: "",
      thinkingTail: "",
      stderrTail: "",
      tools: [],
      model: "glm-5.3-flash:max",
      usage: { input: 42000, output: 900, cacheRead: 0, cacheWrite: 0, cost: 0.31, ctxTokens: 42300, turns: 6 },
    };
    run.tools.push(
      { id: "t1", name: "read", args: '{"path":"src/index.ts"}', status: "succeeded", startedAt: 1, finishedAt: 2 },
      { id: "t2", name: "bash", args: '{"command":"npm test"}', status: "running", startedAt: 3 },
    );
    const running: SubagentTaskRecord = {
      ...base,
      status: "running",
      output: "",
      startedAt: 60_000,
      progress: { kind: "subagent-progress", agent: "explore", startedAt: 0, updatedAt: 5, final: false, runs: [run] },
    };
    const text = formatSubagentTaskStatus(running, 126_000);
    expect(text).toContain("[sub_x] explore · running · 1m6s");
    expect(text).toContain("Task: explore: Review the diff");
    expect(text).toContain("current: bash: npm test");
    expect(text).toContain("turn 6");
    expect(text).toContain("$0.31");
    expect(text).toContain("read: src/index.ts");
    // The output text is delivered by the exit notification, never here.
    expect(text).not.toContain("SECRET-OUTPUT");

    const done: SubagentTaskRecord = { ...base, status: "succeeded", output: "SECRET-OUTPUT", startedAt: 0, finishedAt: 30_000 };
    const doneText = formatSubagentTaskStatus(done, 30_000);
    expect(doneText).toContain("succeeded · 30s");
    expect(doneText).not.toContain("SECRET-OUTPUT");
    expect(doneText).toContain("(no progress yet)");
  });

  it("subagent_status and subagent_stop are session-scoped and stop is idempotent (issue 095)", async () => {
    let registered = new Map<string, JsonObject>();
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool),
        on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
          handlers.set(event, handler);
        },
      } as Parameters<typeof subagentExtension>[0]);
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
    handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "sess-1" } });

    const controller = new AbortController();
    const task: SubagentTaskRecord = {
      id: "sub_ctl",
      parentSessionId: "sess-1",
      description: "scout: recon",
      agent: "scout",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller,
      notifyOnExit: false,
    };
    subagentManager.register(task);
    try {
      const runTool = async (name: string, args: unknown, sessionId?: string) => {
        const tool = registered.get(name)!;
        const execute = tool.execute as (
          id: string,
          input: unknown,
          signal: undefined,
          onUpdate: undefined,
          ctx: { sessionManager: { getSessionId: () => string } },
        ) => Promise<{ content: { type: string; text: string }[] }>;
        return execute("call_1", args, undefined, undefined, { sessionManager: { getSessionId: () => sessionId ?? "sess-1" } });
      };

      // Other session must not see or stop it.
      await expect(runTool("subagent_status", { id: "sub_ctl" }, "other")).rejects.toThrow(/No subagent task/);
      await expect(runTool("subagent_stop", { id: "sub_ctl" }, "other")).rejects.toThrow(/No subagent task/);

      const statusText = (await runTool("subagent_status", { id: "sub_ctl" })).content[0]!.text;
      expect(statusText).toContain("running");

      // Stop: aborts the controller, marks cancelled, idempotent afterwards.
      const stopText = (await runTool("subagent_stop", { id: "sub_ctl" })).content[0]!.text;
      expect(stopText).toContain("Stopped sub_ctl");
      expect(controller.signal.aborted).toBe(true);
      expect(task.status).toBe("cancelled");
      const again = (await runTool("subagent_stop", { id: "sub_ctl" })).content[0]!.text;
      expect(again).toContain("already cancelled");
    } finally {
      await subagentManager.clearSession("sess-1");
    }
  });

  it("sends exit messages with clone-safe details through the manager wiring", async () => {
    // Reproduces the real crash path end-to-end: SubagentTaskManager.complete →
    // extension onExit → flushPendingExits → pi.sendMessage details. Before the fix
    // the raw record (with a live Promise) was handed to sendMessage and crashed
    // pi core's structuredClone before every subsequent LLM call.
    const sent: { customType?: string; content: string; details?: unknown }[] = [];
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const pi = {
      sendMessage: (msg: { customType?: string; content: string; details?: unknown }) => {
        sent.push(msg);
      },
      on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) => {
        handlers.set(event, handler);
      },
    };
    // subagentExtension early-returns under PI_SUBAGENT_CHILD=1 (e.g. when tests run
    // from inside a pi subagent session) — force the parent path.
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension(pi as Parameters<typeof subagentExtension>[0]);
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
    expect(handlers.size).toBeGreaterThan(0);

    // session_start wires currentSessionId; without it the exit callback drops notifications.
    handlers
      .get("session_start")
      ?.({}, { sessionManager: { getSessionId: () => "s-wiring" } });

    const task: SubagentTaskRecord = {
      id: "sub_w",
      parentSessionId: "s-wiring",
      description: "scout run",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller: new AbortController(),
      notifyOnExit: true,
      done: Promise.resolve(),
    };
    subagentManager.register(task);
    subagentManager.complete("sub_w", "ok", false);

    // The notification went through the real flushPendingExits path.
    await vi.waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]?.customType).toBe("subagent-notify");
    const details = sent[0]?.details as Record<string, unknown>;
    expect(details).not.toHaveProperty("controller");
    expect(details).not.toHaveProperty("done");
    expect(details).not.toHaveProperty("notifyOnExit");
    expect(details.id).toBe("sub_w");
    // pi core clones every session message before each LLM call — must never throw.
    expect(() => structuredClone(details)).not.toThrow();

    // Don't leak the task into the process-global singleton for later tests.
    await subagentManager.clearSession("s-wiring");
    expect(subagentManager.list("s-wiring")).toHaveLength(0);
  });
});

// A stand-in pi CLI: emits one assistant message_end every 120ms (one "turn"),
// spawns a long-lived grandchild, and logs everything so tests can verify the
// process tree actually died after abort.
const FAKE_PI_CJS = fakePiScript([
  'const { spawn } = require("node:child_process");',
  'const logFile = process.env.FAKE_PI_LOG;',
  'const log = (line) => fs.appendFileSync(logFile, line + "\\n");',
  'log("start pid=" + process.pid);',
  'const gc = spawn(process.execPath, ["-e", "setInterval(function(){}, 1000)"], { stdio: "ignore" });',
  'log("grandchild " + gc.pid);',
  'let n = 0;',
  'emit({ type: "agent_start" });',
  'setInterval(() => {',
  '  n += 1;',
  '  log("turn " + n);',
  '  if (n > 1) emit({ type: "turn_start" });',
  '  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "turn " + n }], usage: { input: 1, output: 1, cost: { total: 0 }, totalTokens: 2 } } });',
  '}, 120);',
  'process.on("SIGTERM", () => { log("sigterm"); try { process.kill(gc.pid); } catch {} process.exit(0); });',
  'setTimeout(() => { try { process.kill(gc.pid); } catch {} process.exit(0); }, 60000);',
]);

function newRunState(id: string): RunState {
  return {
    id,
    agent: "tester",
    prompt: "keep running",
    sessionId: "session-" + id,
    status: "pending",
    finalText: "",
    textTail: "",
    thinkingTail: "",
    stderrTail: "",
    tools: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ctxTokens: 0, turns: 0 },
  };
}

describe("subagent launch details session pointer (issue 115, fake pi cli)", () => {
  it("carries sessionId + cwd in the launch result and the child spawns with that same --session-id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-launch-ptr-"));
    const fake = join(dir, "fake-pi.cjs");
    const argsLog = join(dir, "args.log");
    // Minimal pi: exit immediately with one assistant message so the tool result
    // resolves; argv goes to a file so the test can read --session-id.
    writeFileSync(
      fake,
      [
        'require("node:fs").appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify(process.argv) + "\\n");',
        'process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");',
        'process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 1, output: 1, cost: { total: 0 }, totalTokens: 2 } } }) + "\\n");',
      ].join("\n"),
    );
    const prev = process.env.PI_CLI_JS;
    process.env.PI_CLI_JS = fake;
    process.env.FAKE_ARGS_LOG = argsLog;
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool),
      });
      const execute = registered.get("subagent")!.execute as (
        id: string,
        input: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: Record<string, unknown>,
      ) => Promise<{ details?: Record<string, unknown> }>;
      const result = await execute(
        "call_ptr",
        {
          task: "pointer check",
          agent: "explore",
          description: "pointer check",
          cwd: dir,
          // Not a tool field: a model/injection must not be able to turn this
          // into --session-id <parent session>.
          id: "11111111-2222-4333-8444-555555555555",
        },
        undefined,
        undefined,
        { sessionManager: { getSessionId: () => "sess-ptr" } },
      );
      const details = result.details ?? {};
      expect(details.status).toBe("running");
      expect(typeof details.id).toBe("string");
      // Pointer fields: a pre-derived session id (not the manager task id) and
      // the resolved target cwd. Clone-safe strings only.
      expect(typeof details.sessionId).toBe("string");
      expect(details.sessionId).not.toBe(details.id);
      expect(details.sessionId).toMatch(/^sub_[0-9a-f]{12}$/);
      expect(details.sessionId).not.toBe("11111111-2222-4333-8444-555555555555");
      expect(details.cwd).toBe(resolve(dir));
      expect(() => structuredClone(details)).not.toThrow();
      expect(details).not.toHaveProperty("sessionFile");

      // The child really ran with the same session id the details advertise.
      // execute is pure background: wait for the child to finish before reading
      // its argv log.
      await subagentManager.get(String(details.id))?.done;
      const argv = JSON.parse(readFileSync(argsLog, "utf-8")) as string[];
      const sidIndex = argv.indexOf("--session-id");
      expect(sidIndex).toBeGreaterThan(-1);
      expect(argv[sidIndex + 1]).toBe(details.sessionId);
      const nameIndex = argv.indexOf("--name");
      expect(nameIndex).toBeGreaterThan(-1);
      expect(argv[nameIndex + 1]).toBe("pointer check");

      const task = subagentManager.get(String(details.id));
      expect(task?.progress?.final).toBe(true);
      expect(toSummaryDetails(task!)).toMatchObject({
        status: "succeeded",
        sessionId: details.sessionId,
        cwd: resolve(dir),
      });
    } finally {
      if (prev === undefined) delete process.env.PI_CLI_JS;
      else process.env.PI_CLI_JS = prev;
      delete process.env.FAKE_ARGS_LOG;
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });

  it("keeps the continued session id untouched in the launch details", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-launch-resume-"));
    const fake = join(dir, "fake-pi.cjs");
    writeFileSync(
      fake,
      'process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");\n' +
        'process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 1, output: 1, cost: { total: 0 }, totalTokens: 2 } } }) + "\\n");',
    );
    const prev = process.env.PI_CLI_JS;
    process.env.PI_CLI_JS = fake;
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool),
      });
      const execute = registered.get("subagent")!.execute as (
        id: string,
        input: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: Record<string, unknown>,
      ) => Promise<{ details?: Record<string, unknown> }>;
      acquireSubagentSession(dir, hermeticAgentDir, "sub_resume_1", "sess-ptr", false).release();
      const sessionDir = join(hermeticAgentDir, "sessions", `--${resolve(dir).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, "test_sub_resume_1.jsonl"), "{}\n");
      const result = await execute(
        "call_ptr2",
        { task: "resume check", agent: "explore", description: "resume check", continueSession: "sub_resume_1", cwd: dir },
        undefined,
        undefined,
        { sessionManager: { getSessionId: () => "sess-ptr" } },
      );
      // the continued session wins: no injected id, and the advertised sessionId IS the continued value.
      expect(result.details?.sessionId).toBe("sub_resume_1");
      await subagentManager.get(String(result.details?.id))?.done;
    } finally {
      if (prev === undefined) delete process.env.PI_CLI_JS;
      else process.env.PI_CLI_JS = prev;
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  });
});

describe("runPi kill semantics (fake pi cli)", () => {
  it("aborts at maxTurns, kills the whole process tree, and reports the limit exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-fake-pi-"));
    const fake = join(dir, "fake-pi.cjs");
    const logFile = join(dir, "fake-pi.log");
    writeFileSync(fake, FAKE_PI_CJS);
    const prev = process.env.PI_CLI_JS;
    process.env.PI_CLI_JS = fake;
    try {
      const state = newRunState("max-turns");
      const t0 = Date.now();
      const r = await runPi(
        dir,
        "run 8 turns of bash",
        { maxTurns: 2, env: { FAKE_PI_LOG: logFile } },
        state,
        () => {},
      );
      const elapsed = Date.now() - t0;

      // The limit is reported immediately (not after the child happens to exit).
      expect(r.limit?.reason).toBe("max_turns");
      expect(r.failed).toBe(true);
      expect(state.status).toBe("failed");
      expect(state.limitReason).toBe("max_turns");
      expect(state.usage.turns).toBe(2);
      expect(elapsed).toBeLessThan(10_000);
      // Real turn count in the message, not the configured limit.
      expect(r.limit?.text).toBe("reached maximum limit of 2 turns (turns: 2)");

      // The child is really dead: log must stop growing.
      await new Promise((s) => setTimeout(s, 500));
      const snap = readFileSync(logFile, "utf-8");
      await new Promise((s) => setTimeout(s, 300));
      expect(readFileSync(logFile, "utf-8")).toBe(snap);
      expect(snap).toContain("turn 2");

      // Tree kill: the grandchild spawned by the fake CLI must be gone too.
      const gcLine = snap.split("\n").find((l) => l.startsWith("grandchild "));
      expect(gcLine).toBeDefined();
      const gcPid = Number(gcLine!.split(" ")[1]);
      expect(Number.isFinite(gcPid)).toBe(true);
      expect(() => process.kill(gcPid, 0)).toThrow();
    } finally {
      if (prev === undefined) delete process.env.PI_CLI_JS;
      else process.env.PI_CLI_JS = prev;
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }, 20000);

  it("times out after timeoutMs and reports paused with the elapsed duration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-fake-pi-"));
    const fake = join(dir, "fake-pi.cjs");
    const logFile = join(dir, "fake-pi.log");
    writeFileSync(fake, FAKE_PI_CJS);
    const prev = process.env.PI_CLI_JS;
    process.env.PI_CLI_JS = fake;
    try {
      const state = newRunState("timeout");
      const r = await runPi(
        dir,
        "long task",
        { timeoutMs: 400, env: { FAKE_PI_LOG: logFile } },
        state,
        () => {},
      );
      expect(r.limit?.reason).toBe("timeout");
      expect(r.failed).toBe(true);
      expect(state.status).toBe("failed");
      expect(state.limitReason).toBe("timeout");
      // Actual elapsed (>= limit) plus the configured limit; under load fmtDur may reach "1s".
      expect(r.limit?.text).toMatch(/^timed out after \d+(?:ms|s) \(limit: 400ms, turns: \d+\)$/);
    } finally {
      if (prev === undefined) delete process.env.PI_CLI_JS;
      else process.env.PI_CLI_JS = prev;
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }, 20000);


});

describe("resolvePiCli resolution paths", () => {
  let tmp = "";
  let savedArgv: string[] = [];
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedArgv = [...process.argv];
    savedEnv = { ...process.env };
    tmp = mkdtempSync(join(tmpdir(), "subagent-cli-"));
  });

  afterEach(() => {
    process.argv = savedArgv;
    for (const k of ["PI_CLI_JS", "npm_config_prefix", "NPM_CONFIG_PREFIX", "APPDATA", "PATH", "Path"]) {
      delete process.env[k];
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  const disableLookupEnv = () => {
    delete process.env.PI_CLI_JS;
    process.env.npm_config_prefix = "";
    process.env.NPM_CONFIG_PREFIX = "";
    process.env.APPDATA = "";
    process.env.PATH = "";
  };

  it("matches the running argv even when pi runs from dist/bundle/cli.js", () => {
    const cliPath = join(tmp, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    mkdirSync(dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, "");
    disableLookupEnv();
    process.argv = [process.execPath, cliPath];
    const cli = resolvePiCli();
    expect(cli.command).toBe(process.execPath);
    expect(cli.args).toEqual([resolve(cliPath)]);
  });

  it("throws when PI_CLI_JS points at a missing file", () => {
    process.env.PI_CLI_JS = join(tmp, "nope.js");
    expect(() => resolvePiCli()).toThrow(/PI_CLI_JS missing/);
  });
});

it("sessionLogPath picks the newest file when several share a session id (issue 115 follow-up)", () => {
  const agentDir = join(tmpdir(), `subagent-agent-dup-${Date.now()}`);
  const cwd = join(tmpdir(), `subagent-cwd-dup-${Date.now()}`);
  const safe = `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const dir = join(agentDir, "sessions", safe);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_sub_dup.jsonl"), "");
  writeFileSync(join(dir, "2026-01-02T00-00-00-000Z_sub_dup.jsonl"), "");
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    expect(sessionLogPath({ cwd, sessionId: "sub_dup" })).toBe(
      join(dir, "2026-01-02T00-00-00-000Z_sub_dup.jsonl"),
    );
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(agentDir, { recursive: true, force: true });
  }
});


describe("shared manager callbacks (reload)", () => {
  it("routes a completion from an older load to the latest callbacks", () => {
    const tasks = new Map<string, import("./subagent.js").SubagentTaskRecord>();
    const oldLoad = new SubagentTaskManager(tasks, true);
    const newLoad = new SubagentTaskManager(tasks, true);
    let seen = "";
    oldLoad.init((task) => {
      seen = `old:${task.id}`;
    });
    newLoad.init((task) => {
      seen = `new:${task.id}`;
    });
    oldLoad.register({
      id: "sub_shared",
      parentSessionId: "s",
      description: "shared",
      status: "running",
      output: "",
      startedAt: 0,
      controller: new AbortController(),
      notifyOnExit: true,
    });
    oldLoad.complete("sub_shared", "done", false);
    expect(seen).toBe("new:sub_shared");
    oldLoad.init(() => {}, () => {});
  });
});

describe("completion notice shape (D3/D10/D13)", () => {
  it("wraps the result in a subagent tag, falls back on empty output, and lists parent background work", async () => {
    const mod = await import("./subagent.js");
    const record = {
      id: "sub_task",
      parentSessionId: "parent-session",
      description: "Review the diff",
      status: "succeeded",
      output: "   ",
      startedAt: 0,
      controller: new AbortController(),
      notifyOnExit: false,
      progress: {
        kind: "subagent-progress",
        agent: "explore",
        startedAt: 0,
        updatedAt: 0,
        final: true,
        runs: [
          {
            id: "run-1",
            agent: "explore",
            prompt: "review",
            sessionId: "sub_child",
            cwd: "/tmp",
            status: "succeeded",
            finalText: "",
            textTail: "",
            thinkingTail: "",
            stderrTail: "",
            tools: [],
            usage: { input: 0, output: 0, cost: 0, totalTokens: 0 },
          },
        ],
      },
    } as unknown as import("./subagent.js").SubagentTaskRecord;

    const key = Symbol.for("pi-extensions.background-work");
    const providers = (globalThis as unknown as Record<symbol, Map<string, unknown>>)[key]!;
    providers.set("test-provider", {
      id: "test-provider",
      running: () => [{ kind: "shell", id: "bg_1", label: "npm test" }],
    });
    mod.subagentManager.register({
      id: "sub_task_running",
      sessionId: "sub_child_2",
      parentSessionId: "parent-session",
      description: "Helper review",
      agent: "explore",
      status: "running",
      output: "",
      startedAt: 0,
      controller: new AbortController(),
      notifyOnExit: false,
    });
    try {
      const text = mod.formatSubagentExitMessage(record);
      expect(text).toContain('<subagent sessionID="sub_child" state="completed" description="Review the diff">');
      expect(text).toContain("Subagent completed without a text response.");
      expect(text).toContain("Background work still running:");
      expect(text).toContain("npm test");
      expect(text).toContain("- subagent (sub_child_2): explore: Helper review");
      expect(text).toContain("</subagent>");
    } finally {
      providers.delete("test-provider");
      await mod.subagentManager.clearSession("parent-session");
    }
  });
});

it("normalizeTask rejects continueSession + id together (issue 115 follow-up)", () => {
  expect(() =>
    normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "sub_1", id: "sub_2" }),
  ).toThrow(/either 'continueSession' or 'id', not both/);
  // Each alone stays fine.
  expect(
    normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "sub_1" }).continueSession,
  ).toBe("sub_1");
  expect(
    normalizeTask({ task: "x", agent: "explore", description: "x", id: "sub_2" }).id,
  ).toBe("sub_2");
});

describe("subagent tool parameters (ADR 0005)", () => {
  const base = { task: "x", agent: "explore", description: "x" };

  it("rejects a parameter the tool does not have and names the valid ones", () => {
    // The parameter that caused the shared-checkout collision: it must fail loudly and teach the right one.
    expect(() => normalizeTask({ ...base, worktree: true } as unknown as SubagentInput)).toThrow(
      /"worktree" is not a parameter.*isolation: "worktree"/,
    );
    expect(() => normalizeTask({ ...base, model: "gpt-5", thinking: "off" } as unknown as SubagentInput)).toThrow(
      /Unknown parameters: model, thinking\. Valid parameters: task, agent, description, tools, cwd, timeoutMs, maxTurns, stallTimeoutMs, isolation\./,
    );
  });

  it("keeps the dedicated message for resume", () => {
    expect(() => normalizeTask({ ...base, resume: "sub_abc12345" } as unknown as SubagentInput)).toThrow(
      /"resume" is not a parameter.*subagent_steer/,
    );
  });

  it("accepts isolation off and worktree, and nothing else", () => {
    expect(normalizeTask({ ...base, isolation: "worktree" }).isolation).toBe("worktree");
    expect(normalizeTask({ ...base, isolation: "off" }).isolation).toBe("off");
    expect(normalizeTask(base).isolation).toBeUndefined();
    expect(() => normalizeTask({ ...base, isolation: true } as unknown as SubagentInput)).toThrow(
      /'isolation' accepts "off" or "worktree"/,
    );
  });

  it("declares isolation as an enum and refuses unknown parameters in the tool schema", () => {
    const registered = new Map<string, JsonObject>();
    const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({ registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool) });
      const parameters = registered.get("subagent")!.parameters as {
        additionalProperties?: boolean;
        properties: Record<string, { enum?: string[] }>;
      };
      expect(parameters.additionalProperties).toBe(false);
      expect(parameters.properties.isolation?.enum).toEqual(["off", "worktree"]);

      // Every tool this extension registers refuses a parameter it does not declare; the host enforces the schema.
      const valid: Record<string, Record<string, unknown>> = {
        subagent: { task: "t", agent: "general", description: "d" },
        subagent_steer: { id: "sub_1", message: "m" },
        subagent_status: { id: "sub_1" },
        subagent_stop: { id: "sub_1" },
      };
      expect([...registered.keys()].sort()).toEqual(Object.keys(valid).sort());
      for (const [name, tool] of registered) {
        const hostTool = tool as unknown as Parameters<typeof validateToolArguments>[0];
        const call = (args: Record<string, unknown>): ToolCall => ({
          type: "toolCall",
          id: "call",
          name,
          arguments: args as ToolCall["arguments"],
        });
        expect(() => validateToolArguments(hostTool, call(valid[name]!)), name).not.toThrow();
        expect(() => validateToolArguments(hostTool, call({ ...valid[name], worktree: true })), name).toThrow();
      }
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
  });
});
