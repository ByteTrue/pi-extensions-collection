import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { registerBackgroundWork } from "../shared/background-work.js";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);
import { resolveAgentRole } from "./roles.js";
import { rpcRunner, type ProgressDetails, type RunState } from "./rpc-runner.js";
import subagentExtension, { subagentManager, type JsonObject } from "./subagent.js";
import {
  acquireSubagentSession,
  defaultTaskCoordinator,
  normalizeTask,
  SubagentTaskManager,
  toMessageDetails,
  toSummaryDetails,
  describeTask,
  formatSubagentStatus,
  formatSubagentTaskStatus,
  sessionLogPath,
  type SubagentInput,
  type SubagentTaskRecord,
} from "./task-coordinator.js";

import { writeFileSync, mkdirSync, rmSync, readFileSync, mkdtempSync } from "node:fs";
import { fakePiScript } from "./test-helpers/fake-pi.js";
import { join, resolve } from "node:path";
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
  it("inherits current model, thinking and active tools on each launch", async () => {
    vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
    vi.stubEnv("PI_REASONING_LEVEL", "medium");
    const launch = vi.spyOn(defaultTaskCoordinator, "launch").mockResolvedValue({ content: [] });
    const tools = new Map<string, JsonObject>();
    let thinking: "low" | "high" = "low";
    let active = ["read"];
    try {
      const pi = {
        registerTool: (tool: JsonObject) => tools.set(String(tool.name), tool),
        getThinkingLevel: () => thinking,
        getActiveTools: () => active,
      };
      subagentExtension(pi);
      const execute = tools.get("subagent")!.execute as (...args: unknown[]) => Promise<unknown>;
      const ctx = { model: { provider: "test", id: "first" } };
      const input = { task: "inspect", agent: "explore", description: "Inspect source files" };
      const run = () => execute("id", input, undefined, undefined, ctx);
      await run();
      expect(launch.mock.calls[0]![0]).toMatchObject({
        inheritedModel: "test/first", inheritedThinking: "low", codemodeActive: false,
      });
      ctx.model = { provider: "other", id: "second" };
      thinking = "high";
      active = ["codemode"];
      await run();
      expect(launch.mock.calls[1]![0]).toMatchObject({
        inheritedModel: "other/second", inheritedThinking: "high", codemodeActive: true,
      });

      const partial = { registerTool: pi.registerTool };
      subagentExtension(partial);
      const fallback = tools.get("subagent")!.execute as typeof execute;
      await fallback("id", input, undefined, undefined, ctx);
      expect(launch.mock.calls[2]![0]).toMatchObject({
        inheritedModel: "other/second", inheritedThinking: "medium", codemodeActive: false,
      });
    } finally {
      launch.mockRestore();
      vi.unstubAllEnvs();
    }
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
      progress: {
        kind: "subagent-progress",
        agent: "scout",
        startedAt: 1,
        updatedAt: 2,
        final: true,
        run: {
          id: "sub_1",
          agent: "scout",
          prompt: "audit",
          sessionId: "sub_1",
          status: "succeeded",
          finalText: "done",
          textTail: "",
          thinkingTail: "",
          stderrTail: "",
          tools: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ctxTokens: 0, turns: 0 },
        },
      },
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
        run: {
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
    // ADR 0007: budgets and tools live strictly on Subagent Role frontmatter.
    expect(props).not.toHaveProperty("tools");
    expect(props).not.toHaveProperty("timeoutMs");
    expect(props).not.toHaveProperty("maxTurns");
    expect(props).not.toHaveProperty("stallTimeoutMs");
    expect(Object.keys(props).sort()).toEqual(["agent", "cwd", "description", "isolation", "task"]);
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
    expect(String(main.description)).toContain("isolation: 'worktree'");
    expect(guidelines).toContain("end your turn");
    expect(String((props.description as JsonObject).description)).toContain("3-5 word");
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
    const progress: ProgressDetails = {
      kind: "subagent-progress",
      agent: "scout",
      startedAt: 0,
      updatedAt: 1,
      final: false,
      run: {
        id: "p",
        agent: "scout",
        prompt: "p",
        sessionId: "sub_p",
        status: "running",
        finalText: "",
        textTail: "",
        thinkingTail: "",
        stderrTail: "",
        tools: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ctxTokens: 0, turns: 0 },
      },
    };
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
      progress: { kind: "subagent-progress", agent: "explore", startedAt: 0, updatedAt: 5, final: false, run },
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

describe("rpcRunner kill semantics (fake pi cli)", () => {
  it("aborts at maxTurns, kills the whole process tree, and reports the limit exactly once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-fake-pi-"));
    const fake = join(dir, "fake-pi.cjs");
    const logFile = join(dir, "fake-pi.log");
    writeFileSync(fake, FAKE_PI_CJS);
    const prev = process.env.PI_CLI_JS;
    process.env.PI_CLI_JS = fake;
    try {
      const t0 = Date.now();
      const r = await rpcRunner.run({
        cwd: dir,
        prompt: "run 8 turns of bash",
        config: { maxTurns: 2, env: { FAKE_PI_LOG: logFile } },
        runId: "max-turns",
        agent: "tester",
        promptSummary: "run 8 turns of bash",
        sessionId: "session-max-turns",
      });
      const elapsed = Date.now() - t0;

      // The limit is reported immediately (not after the child happens to exit).
      expect(r.limit?.reason).toBe("max_turns");
      expect(r.failed).toBe(true);
      expect(r.progress.run.status).toBe("failed");
      expect(r.progress.run.limitReason).toBe("max_turns");
      expect(r.progress.run.usage.turns).toBe(2);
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
    const tasks = new Map<string, SubagentTaskRecord>();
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
    const coord = await import("./task-coordinator.js");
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
        run: {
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
      },
    } as unknown as SubagentTaskRecord;

    const removeProvider = registerBackgroundWork("test-provider", () => [
      { kind: "shell", id: "bg_1", label: "npm test" },
    ]);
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
      const text = coord.formatSubagentExitMessage(record);
      expect(text).toContain('<subagent sessionID="sub_child" state="completed" description="Review the diff">');
      expect(text).toContain("Subagent completed without a text response.");
      expect(text).toContain("Background work still running:");
      expect(text).toContain("npm test");
      expect(text).toContain("- subagent (sub_child_2): explore: Helper review");
      expect(text).toContain("</subagent>");
    } finally {
      removeProvider();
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
      /Unknown parameters: model, thinking\. Valid parameters: task, agent, description, cwd, isolation\./,
    );
  });

  it("gives dedicated messages for removed per-call budget and tools parameters (ADR 0007)", () => {
    expect(() => normalizeTask({ ...base, maxTurns: 6 } as unknown as SubagentInput)).toThrow(
      /maxTurns.*not a parameter.*stall watchdog.*frontmatter.*\/subagent-config/i,
    );
    expect(() => normalizeTask({ ...base, stallTimeoutMs: 0 } as unknown as SubagentInput)).toThrow(
      /stallTimeoutMs.*not a parameter.*frontmatter.*\/subagent-config.*10-minute stall watchdog/i,
    );
    expect(() => normalizeTask({ ...base, timeoutMs: 60_000, stallTimeoutMs: 0 } as unknown as SubagentInput)).toThrow(
      /timeoutMs.*stallTimeoutMs.*not parameters.*frontmatter.*\/subagent-config/i,
    );
    expect(() => normalizeTask({ ...base, tools: ["read"] } as unknown as SubagentInput)).toThrow(
      /"tools" is not a parameter.*frontmatter/i,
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
      const subagentHostTool = registered.get("subagent")! as unknown as Parameters<typeof validateToolArguments>[0];
      const extras: Record<string, unknown>[] = [
        { maxTurns: 6 },
        { timeoutMs: 60_000 },
        { stallTimeoutMs: 0 },
        { tools: ["read"] },
      ];
      for (const extra of extras) {
        expect(() =>
          validateToolArguments(subagentHostTool, {
            type: "toolCall",
            id: "call",
            name: "subagent",
            arguments: { ...valid.subagent, ...extra } as ToolCall["arguments"],
          }),
        ).toThrow();
      }
    } finally {
      if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
  });
});
