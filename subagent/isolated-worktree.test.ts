import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import subagentExtension, { subagentManager, type JsonObject } from "./subagent.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { writeFakePiScript } from "./test-helpers/fake-pi.js";
import { gitSync, makeRepo } from "./test-helpers/git-repo.js";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";
import { defaultTaskCoordinator } from "./task-coordinator.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

// macOS resolves /var to /private/var, so a child process reports its own resolved cwd
// while the test holds the path it created. The worktree is gone by the time we compare,
// so normalize the temp root by prefix rather than calling realpath on a deleted path.
const realTmp = realpathSync(tmpdir());
const normalizeCwd = (path: string) =>
  path.startsWith(realTmp) ? path : `${realTmp}${path.slice(tmpdir().length)}`;

// Every test runs against an empty temp agent dir so a developer's live config
// can never leak into assertions.
const ORIGINAL_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const ORIGINAL_CLI = process.env.PI_CLI_JS;
let hermeticAgentDir: string;

beforeEach(() => {
  hermeticAgentDir = join(tmpdir(), `subagent-isolation-global-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(hermeticAgentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = hermeticAgentDir;
  // A test that forgets its own fake must never reach the real pi CLI.
  process.env.PI_CLI_JS = writeFakePiScript(hermeticAgentDir, ['emit({ type: "agent_start" });']);
});

afterEach(() => {
  if (ORIGINAL_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = ORIGINAL_AGENT_DIR;
  if (ORIGINAL_CLI === undefined) delete process.env.PI_CLI_JS;
  else process.env.PI_CLI_JS = ORIGINAL_CLI;
  rmSync(hermeticAgentDir, { recursive: true, force: true });
});

type ToolExecute = (
  id: string,
  input: unknown,
  signal: undefined,
  onUpdate: undefined,
  ctx: Record<string, unknown>,
) => Promise<{ content: { type: "text"; text: string }[]; details?: Record<string, unknown> }>;

type HostApi = Parameters<typeof subagentExtension>[0];
type EventHandler = Parameters<NonNullable<HostApi["on"]>>[1];

/** Registers the extension the way the host does and returns the two tool entry points and its event handlers. */
function registerTools(extra: Partial<HostApi> = {}): { subagent: ToolExecute; steer: ToolExecute; handlers: Map<string, EventHandler> } {
  const registered = new Map<string, JsonObject>();
  const handlers = new Map<string, EventHandler>();
  const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    subagentExtension({
      registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool),
      on: (name: string, handler: EventHandler) => void handlers.set(name, handler),
      sendMessage: () => {},
      ...extra,
    });
  } finally {
    if (prevChildEnv !== undefined) process.env.PI_SUBAGENT_CHILD = prevChildEnv;
  }
  return {
    subagent: registered.get("subagent")!.execute as ToolExecute,
    steer: registered.get("subagent_steer")!.execute as ToolExecute,
    handlers,
  };
}

const CTX = { sessionManager: { getSessionId: () => "sess-iso" } };
const DONE_EVENTS = [
  'emit({ type: "agent_start" });',
  'emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 1, output: 1, cost: { total: 0 }, totalTokens: 2 } } });',
];
const LOG_CWD = 'fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cwd: process.cwd() }) + "\\n");';
// Reading the prompt keeps stdin alive; unref lets the fake exit once it has answered.
const LOG_PROMPT =
  'process.stdin.once("data", (d) => { fs.appendFileSync(process.env.FAKE_LOG, "PROMPT " + d.toString()); process.stdin.pause(); process.stdin.unref(); });';

/** Windows can still hold a killed child's handles when a run settles; cleanup must not mask an assertion. */
function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

/** A directory for the fake CLI and its log, kept outside the repository so the checkout stays clean. */
function makeScratch(): string {
  return mkdtempSync(join(tmpdir(), "subagent-isolation-scratch-"));
}

describe("subagent isolation: worktree (ADR 0005)", () => {
  it("runs the child in the worktree and lands its work on a branch when it completes", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    const head = gitSync(repo, "rev-parse", "HEAD");
    const log = join(scratch, "child.log");
    process.env.FAKE_LOG = log;
    process.env.PI_CLI_JS = writeFakePiScript(scratch, [
      LOG_CWD,
      LOG_PROMPT,
      'fs.writeFileSync(require("node:path").join(process.cwd(), "feature.txt"), "from child\\n");',
      ...DONE_EVENTS,
    ]);
    const { subagent } = registerTools();
    try {
      const result = await subagent(
        "call_iso",
        { task: "add the feature", agent: "explore", description: "add the feature", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      const details = result.details ?? {};
      const branch = `pi-agent-${String(details.id)}`;

      // The launch result points at the worktree, not the parent's checkout.
      expect(details.cwd).not.toBe(resolve(repo));
      expect(String(details.cwd)).toMatch(/pi-agent-sub_[0-9a-f]{12}-[0-9a-f]{8}/);

      const task = subagentManager.get(String(details.id))!;
      await task.done;

      // The child really ran there, and was told it is an isolated copy.
      const logged = readFileSync(log, "utf-8");
      expect(normalizeCwd(JSON.parse(logged.split("\n")[0] ?? "{}").cwd)).toBe(normalizeCwd(String(details.cwd)));
      expect(logged).toContain("isolated git worktree");
      // The note names the worktree; the prompt arrives as JSON, so its backslashes are escaped.
      const unescape = (s: string) => s.replace(/\\+/g, "/");
      expect(unescape(logged)).toContain(unescape(String(details.cwd)));

      // The worktree is gone; its work is on the branch; the parent's checkout never moved.
      expect(existsSync(String(details.cwd))).toBe(false);
      expect(gitSync(repo, "show", `${branch}:feature.txt`)).toBe("from child");
      expect(gitSync(repo, "rev-parse", "HEAD")).toBe(head);
      expect(gitSync(repo, "status", "--porcelain")).toBe("");
      expect(task.output).toContain(`git merge ${branch}`);
    } finally {
      delete process.env.FAKE_LOG;
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("fails the call without starting a child when the worktree cannot be created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-isolation-nogit-"));
    const { subagent } = registerTools();
    const before = subagentManager.list().length;
    try {
      await expect(
        subagent("call_bad", { task: "x", agent: "explore", description: "x", cwd: dir, isolation: "worktree" }, undefined, undefined, CTX),
      ).rejects.toThrow(/not a git repository/);
      expect(subagentManager.list().length).toBe(before);
    } finally {
      removeDir(dir);
    }
  }, 20000);

  it("keeps the child's own commits on the branch when it is stopped mid-run", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    const log = join(scratch, "child.log");
    process.env.FAKE_LOG = log;
    process.env.PI_CLI_JS = writeFakePiScript(scratch, [
      LOG_CWD,
      'const { execFileSync } = require("node:child_process");',
      'fs.writeFileSync(require("node:path").join(process.cwd(), "feature.txt"), "committed\\n");',
      'execFileSync("git", ["add", "-A"], { cwd: process.cwd() });',
      'execFileSync("git", ["commit", "-q", "-m", "feat: the child committed"], { cwd: process.cwd() });',
      'fs.appendFileSync(process.env.FAKE_LOG, "ready\\n");',
      "setInterval(() => {}, 1000);",
    ]);
    const { subagent } = registerTools();
    try {
      const result = await subagent(
        "call_stop",
        { task: "long work", agent: "explore", description: "long work", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      const details = result.details ?? {};
      const branch = `pi-agent-${String(details.id)}`;
      await waitFor(() => existsSync(log) && readFileSync(log, "utf-8").includes("ready"), "the child to commit");

      expect(subagentManager.stop(String(details.id))).toBe(true);
      await subagentManager.get(String(details.id))!.done;

      expect(existsSync(String(details.cwd))).toBe(false);
      expect(gitSync(repo, "log", "-1", "--format=%s", branch)).toBe("feat: the child committed");
      expect(gitSync(repo, "show", `${branch}:feature.txt`)).toBe("committed");
      expect(gitSync(repo, "status", "--porcelain")).toBe("");
      expect(subagentManager.get(String(details.id))!.output).toContain(`git merge ${branch}`);
    } finally {
      delete process.env.FAKE_LOG;
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("discards the worktree when the launch fails before the child starts", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    // A file where the agent directory should be makes the session lock fail, after the worktree exists.
    const blocked = join(scratch, "agent-dir-is-a-file");
    writeFileSync(blocked, "not a directory\n");
    process.env.PI_CODING_AGENT_DIR = blocked;
    const { subagent } = registerTools();
    try {
      await expect(
        subagent("call_lock", { task: "x", agent: "explore", description: "x", cwd: repo, isolation: "worktree" }, undefined, undefined, CTX),
      ).rejects.toThrow(/Cannot create private subagent session state/);

      // Nothing ran in it, so nothing would ever settle it. Git removed it, so the
      // repository no longer knows about it and its directory is gone with it.
      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("pi-agent-");
    } finally {
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("prunes the entries of worktrees whose directory is gone when the session shuts down", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    process.env.FAKE_LOG = join(scratch, "child.log");
    process.env.PI_CLI_JS = writeFakePiScript(scratch, DONE_EVENTS);
    const { subagent, handlers } = registerTools();
    try {
      const result = await subagent(
        "call_prune",
        { task: "look around", agent: "explore", description: "look around", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      await subagentManager.get(String(result.details?.id))!.done;

      // What a process that died between `git worktree add` and its cleanup leaves behind.
      const stale = join(scratch, "stale-worktree");
      gitSync(repo, "worktree", "add", "--detach", stale, "HEAD");
      removeDir(stale);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain("stale-worktree");

      await handlers.get("session_shutdown")?.({ reason: "quit" }, CTX as Parameters<EventHandler>[1]);

      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("stale-worktree");
    } finally {
      delete process.env.FAKE_LOG;
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("preserves uncommitted work on the branch when the child fails", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    const log = join(scratch, "child.log");
    process.env.FAKE_LOG = log;
    process.env.PI_CLI_JS = writeFakePiScript(scratch, [
      LOG_CWD,
      'fs.writeFileSync(require("node:path").join(process.cwd(), "feature.txt"), "half done\\n");',
      "process.exit(3);",
    ]);
    const { subagent } = registerTools();
    try {
      const result = await subagent(
        "call_fail",
        { task: "doomed", agent: "explore", description: "doomed", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      const details = result.details ?? {};
      const branch = `pi-agent-${String(details.id)}`;
      const task = subagentManager.get(String(details.id))!;
      await task.done;

      expect(task.status).toBe("failed");
      expect(existsSync(String(details.cwd))).toBe(false);
      expect(gitSync(repo, "show", `${branch}:feature.txt`)).toBe("half done");
      expect(gitSync(repo, "log", "-1", "--format=%s", branch)).toBe("pi-agent: doomed");
      expect(task.output).toContain(`git merge ${branch}`);
    } finally {
      delete process.env.FAKE_LOG;
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);
});

describe("subagent isolation: continuation (ADR 0005)", () => {
  it("refuses to continue a task whose worktree was kept because the work could not be preserved", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    // No commit identity anywhere, so the preservation commit cannot be created.
    gitSync(repo, "config", "--unset", "user.email");
    gitSync(repo, "config", "--unset", "user.name");
    gitSync(repo, "config", "user.useConfigOnly", "true");
    const emptyGlobal = join(scratch, "empty-gitconfig");
    writeFileSync(emptyGlobal, "");
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.FAKE_LOG = join(scratch, "child.log");
    process.env.PI_CLI_JS = writeFakePiScript(scratch, [
      'fs.writeFileSync(require("node:path").join(process.cwd(), "feature.txt"), "half done\\n");',
      ...DONE_EVENTS,
    ]);
    const { subagent, steer } = registerTools();
    let worktreePath: string | undefined;
    try {
      const result = await subagent(
        "call_kept",
        { task: "add the feature", agent: "explore", description: "add the feature", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      const details = result.details ?? {};
      worktreePath = String(details.cwd);
      const task = subagentManager.get(String(details.id))!;
      await task.done;

      // The work is still on disk, no branch claims it, and the notice says where it is.
      expect(existsSync(join(worktreePath, "feature.txt"))).toBe(true);
      expect(gitSync(repo, "branch", "--list", `pi-agent-${details.id}`)).toBe("");
      expect(task.output).toContain(`Worktree kept at ${worktreePath}`);
      expect(task.output).toContain("could not be preserved");

      // The refusal names the worktree and why it was kept, not a branch that does not exist.
      await expect(steer("st_kept", { id: details.id, message: "keep going" }, undefined, undefined, CTX)).rejects.toThrow(
        `its worktree at ${worktreePath} was kept because the task's work could not be preserved`,
      );
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
      delete process.env.FAKE_LOG;
      if (worktreePath) removeDir(worktreePath);
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("refuses to continue a task whose worktree held work", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    process.env.FAKE_LOG = join(scratch, "child.log");
    process.env.PI_CLI_JS = writeFakePiScript(scratch, [
      'fs.writeFileSync(require("node:path").join(process.cwd(), "feature.txt"), "from child\\n");',
      ...DONE_EVENTS,
    ]);
    const { subagent, steer } = registerTools();
    try {
      const result = await subagent(
        "call_d1",
        { task: "add the feature", agent: "explore", description: "add the feature", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      const details = result.details ?? {};
      const branch = `pi-agent-${String(details.id)}`;
      await subagentManager.get(String(details.id))!.done;

      // A continuation would start in a fresh copy that does not hold the task's edits.
      await expect(steer("st_d1", { id: details.id, message: "keep going" }, undefined, undefined, CTX)).rejects.toThrow(
        new RegExp(`worktree no longer exists.*${branch}`),
      );
    } finally {
      delete process.env.FAKE_LOG;
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("continues in the parent's checkout when the worktree was clean", async () => {
    const repo = makeRepo();
    const scratch = makeScratch();
    const log = join(scratch, "child.log");
    process.env.FAKE_LOG = log;
    process.env.PI_CLI_JS = writeFakePiScript(scratch, [LOG_CWD, ...DONE_EVENTS]);
    const { subagent, steer } = registerTools();
    try {
      const first = await subagent(
        "call_d2",
        { task: "look around", agent: "explore", description: "look around", cwd: repo, isolation: "worktree" },
        undefined,
        undefined,
        CTX,
      );
      const firstDetails = first.details ?? {};
      const worktreePath = String(firstDetails.cwd);
      await subagentManager.get(String(firstDetails.id))!.done;
      expect(existsSync(worktreePath)).toBe(false);

      // The fake CLI writes no transcript; the continuation needs one to resume.
      const sessionDir = join(hermeticAgentDir, "sessions", `--${resolve(worktreePath).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, `2026-01-01T00-00-00-000Z_${String(firstDetails.sessionId)}.jsonl`), "{}\n");

      const continued = await steer("st_d2", { id: firstDetails.id, message: "keep going" }, undefined, undefined, CTX);
      const continuedDetails = continued.details ?? {};

      // No worktree this time: the child session resumes in the parent's checkout.
      expect(continuedDetails.cwd).toBe(resolve(repo));
      expect(continuedDetails.revivedFrom).toBe(firstDetails.id);
      await subagentManager.get(String(continuedDetails.id))!.done;

      const cwds = readFileSync(log, "utf-8")
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line).cwd);
      expect(cwds.map(normalizeCwd)).toEqual([normalizeCwd(worktreePath), normalizeCwd(resolve(repo))]);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("pi-agent-");
    } finally {
      delete process.env.FAKE_LOG;
      removeDir(repo);
      removeDir(scratch);
    }
  }, 20000);

  it("shows one non-turn Pi notification for multiple leftover worktrees on every startup", async () => {
    const repo = makeRepo();
    const first = join(tmpdir(), "pi-agent-sub_warn_a-11111111");
    const second = join(tmpdir(), "pi-agent-sub_warn_b-22222222");
    const unjournaled = join(tmpdir(), "pi-agent-sub_warn_c-33333333");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { handlers } = registerTools();
    const notifications: Array<{ message: string; type?: string }> = [];
    try {
      mkdirSync(first);
      writeFileSync(join(first, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "missing-a")}\n`);
      writeFileSync(first + ".pi-reported", "");
      mkdirSync(second);
      writeFileSync(join(second, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "missing-b")}\n`);
      writeFileSync(second + ".pi-reported", "");
      mkdirSync(unjournaled);
      writeFileSync(join(unjournaled, "unsaved.txt"), "keep me");
      await handlers.get("session_start")?.({}, {
        ...CTX,
        ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
      });
      const calls = warn.mock.calls.map(args => String(args[0])).filter(msg => msg.includes("isolated worktree"));
      expect(calls).toHaveLength(0);
      expect(notifications).toEqual([{
        message: "3 leftover isolated worktrees need review. Worktree contents were kept for safety.",
        type: "warning",
      }]);
      expect(existsSync(first + ".pi-reported")).toBe(false);

      const restartedNotifications: Array<{ message: string; type?: string }> = [];
      const restarted = registerTools();
      await restarted.handlers.get("session_start")?.({}, {
        ...CTX,
        ui: { notify: (message: string, type?: string) => restartedNotifications.push({ message, type }) },
      });
      expect(restartedNotifications).toEqual([{
        message: "3 leftover isolated worktrees need review. Worktree contents were kept for safety.",
        type: "warning",
      }]);
    } finally {
      warn.mockRestore();
      removeDir(first + ".pi-reported");
      removeDir(second + ".pi-reported");
      removeDir(unjournaled);
      removeDir(first);
      removeDir(second);
      removeDir(repo);
    }
  });

  it("delivers a delayed startup notification to the session active after recovery", async () => {
    let finishRecovery!: () => void;
    const recovery = new Promise<void>((resolveRecovery) => { finishRecovery = resolveRecovery; });
    const recover = vi.spyOn(defaultTaskCoordinator, "recoverOrphans").mockReturnValue(recovery);
    const sweep = vi.spyOn(defaultTaskCoordinator, "sweepWorktrees").mockResolvedValue([
      { path: "C:/temp/retained", repo: "C:/repo" },
    ]);
    const { handlers } = registerTools();
    const startupNotifications: Array<{ message: string; type?: string }> = [];
    const switchedNotifications: Array<{ message: string; type?: string }> = [];
    const ctxFor = (id: string, file: string, notifications: Array<{ message: string; type?: string }>) => ({
      sessionManager: { getSessionId: () => id, getSessionFile: () => file },
      ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) },
    });
    try {
      const starting = handlers.get("session_start")?.({}, ctxFor("session-a", "a.jsonl", startupNotifications));
      await handlers.get("session_switch")?.({}, ctxFor("session-b", "b.jsonl", switchedNotifications));
      finishRecovery();
      await starting;

      expect(startupNotifications).toHaveLength(0);
      expect(switchedNotifications).toContainEqual({
        message: "1 leftover isolated worktree needs review. Worktree contents were kept for safety.",
        type: "warning",
      });
      expect(sweep).toHaveBeenCalledOnce();
    } finally {
      recover.mockRestore();
      sweep.mockRestore();
    }
  });

  it("skips the proactive worktree sweep in non-interactive print and json sessions", async () => {
    const recover = vi.spyOn(defaultTaskCoordinator, "recoverOrphans").mockResolvedValue(undefined);
    const sweep = vi.spyOn(defaultTaskCoordinator, "sweepWorktrees").mockResolvedValue([]);
    try {
      for (const mode of ["print", "json"] as const) {
        const { handlers } = registerTools({ getSettings: () => ({}) });
        await handlers.get("session_start")?.({}, { ...CTX, mode });
      }
      expect(recover).toHaveBeenCalledTimes(2);
      expect(sweep).not.toHaveBeenCalled();

      const { handlers } = registerTools({ getSettings: () => ({}) });
      await handlers.get("session_start")?.({}, { ...CTX, mode: "tui" });
      expect(sweep).toHaveBeenCalledWith({ cleanupPeriodDays: 30 });
    } finally {
      recover.mockRestore();
      sweep.mockRestore();
    }
  });

  it("passes cleanupPeriodDays to the worktree sweep and skips invalid or unreadable settings", async () => {
    const recover = vi.spyOn(defaultTaskCoordinator, "recoverOrphans").mockResolvedValue(undefined);
    const sweep = vi.spyOn(defaultTaskCoordinator, "sweepWorktrees").mockResolvedValue([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const configured = registerTools({ getSettings: () => ({ cleanupPeriodDays: 7 }) });
      await configured.handlers.get("session_start")?.({}, { ...CTX, mode: "tui" });
      expect(sweep).toHaveBeenLastCalledWith({ cleanupPeriodDays: 7 });

      const defaulted = registerTools();
      await defaulted.handlers.get("session_start")?.({}, { ...CTX, mode: "rpc" });
      expect(sweep).toHaveBeenLastCalledWith({ cleanupPeriodDays: 30 });

      sweep.mockClear();
      const invalid = registerTools({ getSettings: () => ({ cleanupPeriodDays: 0 }) });
      await invalid.handlers.get("session_start")?.({}, { ...CTX, mode: "tui" });
      expect(sweep).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cleanupPeriodDays must be a number >= 1"));

      warn.mockClear();
      const broken = registerTools({ getSettings: () => { throw new Error("unreadable settings"); } });
      await broken.handlers.get("session_start")?.({}, { ...CTX, mode: "tui" });
      expect(sweep).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot read cleanupPeriodDays"));
    } finally {
      warn.mockRestore();
      recover.mockRestore();
      sweep.mockRestore();
    }
  });
});
