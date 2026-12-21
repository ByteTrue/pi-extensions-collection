import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));

import { subagentOrphanDir } from "../shared/process-supervision.js";
import subagentExtension, { runSubagentCommand, subagentManager, type JsonObject, type PiToolResult } from "./subagent.js";

type CommandContext = Parameters<typeof runSubagentCommand>[0];

// Durable completion notices are written under `<agentDir>/completion-notices`, so without
// this the suite deposits one fixture per run into the real ~/.pi/agent — 90 of them had
// accumulated before anyone noticed. Stubbing the agent dir before any registration keeps
// the fake child's transcript under the same root, so both sides still agree.
const agentDir = mkdtempSync(join(tmpdir(), "subagent-steer-agent-"));
// Set at module scope, before the describe body snapshots `previousEnv`: that snapshot is
// what every afterEach restores, so a value installed later in a hook is deleted after the
// first test and the rest of the suite writes to the real agent dir again.
const inheritedAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
afterAll(() => {
  if (inheritedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = inheritedAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
  removeIsolatedTmpdir();
});

type Tool = JsonObject & {
  execute: (
    id: string,
    input: unknown,
    signal?: AbortSignal,
    onUpdate?: (result: PiToolResult) => void,
    ctx?: { cwd?: string; sessionManager?: { getSessionId: () => string; getSessionFile?: () => string | undefined } },
  ) => Promise<PiToolResult>;
};

function registerTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    subagentExtension({
      registerTool: (tool: JsonObject) => tools.set(String(tool.name), tool as Tool),
    });
  } finally {
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
  }
  return tools;
}

const RPC_FAKE_PI = String.raw`
const fs = require("node:fs");
const log = (value) => fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(value) + "\n");
let buffer = "";
let steerCount = 0;
const write = (value) => process.stdout.write(JSON.stringify(value) + "\n");
// A settling child leaves a transcript behind, so its parent can continue it later.
const path = require("node:path");
const args = process.argv;
if (process.env.FAKE_PI_SETTLE_AFTER_PROMPT === "1") log({ type: "argv", argv: args.slice(2) });
const sessionId = args[args.indexOf("--session-id") + 1];
if (process.env.FAKE_PI_SETTLE_AFTER_PROMPT === "1" && args.includes("--session-id") && process.env.PI_CODING_AGENT_DIR) {
  const safe = "--" + process.cwd().replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  const sessionDir = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", safe);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, "2026-12-08T00-00-00-000Z_" + sessionId + ".jsonl"), "{}\n");
}
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    log(command);
    if (command.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } }) + "\n");
      process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\n");
      if (process.env.FAKE_PI_SETTLE_AFTER_PROMPT === "1") {
        write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
        write({ type: "agent_settled" });
        log({ type: "child_settled" });
      }
    } else if (command.type === "steer") {
      if (process.env.FAKE_PI_REJECT_STEER === "1") {
        write({ type: "response", id: command.id, command: "steer", success: false, error: "steering rejected by fake Pi" });
        continue;
      }
      if (process.env.FAKE_PI_IGNORE_STEER === "1") continue;
      if (process.env.FAKE_PI_EXIT_ON_STEER === "1") process.exit(23);
      if (process.env.FAKE_PI_SETTLE_ON_STEER === "1") {
        write({ type: "agent_settled" });
        setTimeout(() => write({ type: "response", id: command.id, command: "steer", success: true, data: { disposition: "queued" } }), 25);
        continue;
      }
      const disposition = process.env.FAKE_PI_HANDLE_STEER === "1" ? "handled" : "queued";
      write({ type: "response", id: command.id, command: "steer", success: true, data: { disposition } });
      if (disposition === "handled" || process.env.FAKE_PI_SKIP_DELIVERY === "1") continue;
      const index = ++steerCount;
      const deliver = () => write({ type: "message_end", message: { role: "user", content: [{ type: "text", text: command.message }] } });
      if (process.env.FAKE_PI_DELAY_FIRST_DELIVERY === "1" && index === 1) setTimeout(deliver, 200);
      else if (process.env.FAKE_PI_LATE_FIRST_DELIVERY === "1" && index === 1) setTimeout(deliver, 3_200);
      else if (process.env.FAKE_PI_SKIP_SECOND_DELIVERY === "1" && index === 2) continue;
      else deliver();
    }
  }
});
process.stdin.on("end", () => {
  log({ type: "stdin_end" });
  if (process.env.FAKE_PI_HOLD_EXIT === "1") setTimeout(() => process.exit(0), 250);
  else process.exit(0);
});
`;

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for fake Pi.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function loggedEntries(logFile: string): Array<{ type?: string; message?: string; argv?: string[] }> {
  const text = readFileSync(logFile, "utf8").trim();
  return text ? text.split("\n").map((line) => JSON.parse(line)) : [];
}

describe("subagent steering", () => {
  const dirs: string[] = [];
  const sessions = new Set<string>();
  const previousEnv = new Map(
    ["PI_CLI_JS", "PI_CODING_AGENT_DIR", "FAKE_PI_LOG", "FAKE_PI_DELAY_FIRST_DELIVERY", "FAKE_PI_SKIP_DELIVERY", "FAKE_PI_SETTLE_AFTER_PROMPT", "FAKE_PI_HOLD_EXIT", "FAKE_PI_REJECT_STEER", "FAKE_PI_IGNORE_STEER", "FAKE_PI_EXIT_ON_STEER", "FAKE_PI_HANDLE_STEER", "FAKE_PI_SETTLE_ON_STEER", "FAKE_PI_LATE_FIRST_DELIVERY", "FAKE_PI_SKIP_SECOND_DELIVERY"]
      .map((key) => [key, process.env[key]] as const),
  );

  afterEach(async () => {
    await Promise.all([...sessions].map((session) => subagentManager.clearSession(session)));
    sessions.clear();
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function launchFake(name: string, parentSessionId: string, extra: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), `subagent-${name}-`));
    dirs.push(dir);
    const logFile = join(dir, "commands.jsonl");
    writeFileSync(logFile, "");
    const fake = join(dir, "fake-pi.cjs");
    writeFileSync(fake, RPC_FAKE_PI);
    process.env.PI_CLI_JS = fake;
    process.env.FAKE_PI_LOG = logFile;
    const tools = registerTools();
    sessions.add(parentSessionId);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => parentSessionId } };
    const launched = await tools.get("subagent")!.execute(
      `launch-${name}`,
      { task: "keep working", agent: "explore", description: name, ...extra },
      undefined,
      undefined,
      ctx,
    );
    return { tools, ctx, dir, logFile, taskId: (launched.details as { id: string }).id };
  }

  it("steers a running task through the real child stdio and acknowledges delivery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-steer-"));
    dirs.push(dir);
    const logFile = join(dir, "commands.jsonl");
    writeFileSync(logFile, "");
    const fake = join(dir, "fake-pi.cjs");
    writeFileSync(fake, RPC_FAKE_PI);
    process.env.PI_CLI_JS = fake;
    process.env.FAKE_PI_LOG = logFile;
    const tools = registerTools();
    const sessionId = "steer-parent";
    sessions.add(sessionId);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => sessionId } };

    const launched = await tools.get("subagent")!.execute(
      "launch-1",
      { task: "keep working", agent: "explore", description: "steer integration" },
      undefined,
      undefined,
      ctx,
    );
    const launchDetails = launched.details as { id: string };
    const steered = await tools.get("subagent_steer")!.execute(
      "steer-1",
      { id: launchDetails.id, message: "Prefer the existing helper" },
      undefined,
      undefined,
      ctx,
    );

    expect(steered.content[0]?.text).toContain("Delivered");
    expect(steered.details).toMatchObject({ id: launchDetails.id, status: "running", steerDisposition: "delivered" });
    const commands = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(commands.map((command) => command.type)).toEqual(["prompt", "steer"]);
    expect(commands[1].message).toContain("Mid-run steering from the parent orchestrator");
    expect(commands[1].message).toContain("Prefer the existing helper");
    expect(commands[1].message).toContain("Do not restart the task");
  });

  it("supports /subagent steer and shows the delivery receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-steer-command-"));
    dirs.push(dir);
    const logFile = join(dir, "commands.jsonl");
    writeFileSync(logFile, "");
    const fake = join(dir, "fake-pi.cjs");
    writeFileSync(fake, RPC_FAKE_PI);
    process.env.PI_CLI_JS = fake;
    process.env.FAKE_PI_LOG = logFile;
    const tools = registerTools();
    const sessionId = "steer-command-parent";
    sessions.add(sessionId);
    const notices: string[] = [];
    const ctx = {
      cwd: dir,
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify: (message: string) => notices.push(message) },
    } as unknown as CommandContext;
    const launched = await tools.get("subagent")!.execute(
      "launch-command",
      { task: "keep working", agent: "explore", description: "steer command" },
      undefined,
      undefined,
      ctx,
    );
    const taskId = (launched.details as { id: string }).id;

    await runSubagentCommand(ctx, `steer ${taskId} Use the shared parser`);

    expect(notices).toEqual([`Delivered steering to ${taskId}.`]);
    const commands = readFileSync(logFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(commands.at(-1)).toMatchObject({ type: "steer", message: expect.stringContaining("Use the shared parser") });
  });

  it("continues a settled task through /subagent steer (a Continuation Message starts a new run)", async () => {
    process.env.FAKE_PI_SETTLE_AFTER_PROMPT = "1";
    const agentDir = mkdtempSync(join(tmpdir(), "steer-continuation-agent-"));
    dirs.push(agentDir);
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    writeFileSync(join(agentDir, "agents", "explore.md"), "---\ntools: read\n---\n");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const { tools, ctx, logFile, taskId } = await launchFake("steer-continuation", "steer-continuation-parent");
    await subagentManager.get(taskId)!.done;
    expect(subagentManager.get(taskId)!.status).toBe("succeeded");
    // The run directory carries the private sidecar a later Pi process rehydrates from.
    const sidecar = JSON.parse(readFileSync(join(subagentManager.get(taskId)!.asyncRun!.dir, "continuation.json"), "utf8")) as Record<string, unknown>;
    expect(sidecar).toMatchObject({ taskId, parentSessionId: "steer-continuation-parent", sessionId: subagentManager.get(taskId)!.sessionId });
    expect(sidecar).not.toHaveProperty("tools");
    expect(sidecar).not.toHaveProperty("budget");

    const notices: string[] = [];
    await runSubagentCommand({ ...ctx, ui: { notify: (message: string) => notices.push(message) } } as unknown as CommandContext, `steer ${taskId} Continue remaining work`);

    expect(notices).toEqual([expect.stringMatching(new RegExp(`^Task ${taskId} already settled \\(succeeded\\); sent as a Continuation Message — new task ID: sub_[0-9a-f]{12}\\.$`))]);
    const continued = subagentManager.list("steer-continuation-parent").find((task) => task.revivedFrom === taskId);
    expect(continued).toBeDefined();
    expect(continued?.sessionId).toBe(subagentManager.get(taskId)!.sessionId);
    await waitFor(() => loggedEntries(logFile).filter((entry) => entry.type === "prompt").length === 2);
    const prompts = loggedEntries(logFile).filter((entry) => entry.type === "prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.message).toContain("keep working");
    expect(prompts[1]?.message).toContain("Continue remaining work");
    // Both runs resolve tools, model, and thinking from the role document.
    const argvs = loggedEntries(logFile).flatMap((entry) => (entry.type === "argv" && entry.argv ? [entry.argv] : []));
    expect(argvs).toHaveLength(2);
    for (const argv of argvs) {
      expect(argv).toContain("read");
      expect(argv[argv.indexOf("--tools") + 1]).toBe("read");
    }
  });

  it("continues an interrupted run after a restart by rehydrating it from its run directory", async () => {
    process.env.FAKE_PI_SETTLE_AFTER_PROMPT = "1";
    const agentDir = mkdtempSync(join(tmpdir(), "steer-rehydrate-agent-"));
    dirs.push(agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const parentSessionId = "steer-rehydrate-parent";
    const resumedParentSessionId = "steer-rehydrate-parent-after-restart";
    const parentSessionDir = mkdtempSync(join(tmpdir(), "steer-rehydrate-session-"));
    dirs.push(parentSessionDir);
    const parentSessionFile = join(parentSessionDir, "current.jsonl");
    const otherParentSessionFile = join(parentSessionDir, "other.jsonl");
    sessions.add(parentSessionId);
    sessions.add(resumedParentSessionId);

    // A run that the previous Pi process left behind: its owner died, the reaper marked it
    // interrupted, and the in-memory task record is gone.
    const runDir = mkdtempSync(join(subagentOrphanDir(), "run-12345-"));
    dirs.push(runDir);
    const cwd = mkdtempSync(join(tmpdir(), "steer-rehydrate-cwd-"));
    dirs.push(cwd);
    const childSessionId = "sub_abcdefabcdef";
    const interruptedId = "sub_1234567890ab";
    const sessionFile = join(agentDir, "sessions", "x", "2026-12-08T00-00-00-000Z_" + childSessionId + ".jsonl");
    writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "failed", partial: true, limitReason: "interrupted", pid: 999_999_999, startedAt: "2026-12-08T00:00:00.000Z", endedAt: "2026-12-08T00:30:00.000Z", steps: [{ agent: "explore", status: "failed", sessionFile }] }));
    writeFileSync(join(runDir, "continuation.json"), JSON.stringify({ taskId: interruptedId, parentSessionId, parentSessionFile, agent: "explore", description: "interrupted work", cwd, sessionId: childSessionId, budget: { maxTurns: 3 }, tools: ["read"], startedAt: "2026-12-08T00:00:00.000Z" }));
    mkdirSync(join(agentDir, "subagent-sessions"), { recursive: true });
    writeFileSync(join(agentDir, "subagent-sessions", childSessionId + ".json"), JSON.stringify({ parentSessionId, parentSessionFile, cwd }));
    const sessionDir = join(agentDir, "sessions", "--" + resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "2026-12-08T00-00-00-000Z_" + childSessionId + ".jsonl"), "{}\n");

    const dir = mkdtempSync(join(tmpdir(), "subagent-steer-rehydrate-"));
    dirs.push(dir);
    const logFile = join(dir, "commands.jsonl");
    writeFileSync(logFile, "");
    writeFileSync(join(dir, "fake-pi.cjs"), RPC_FAKE_PI);
    process.env.PI_CLI_JS = join(dir, "fake-pi.cjs");
    process.env.FAKE_PI_LOG = logFile;
    const tools = registerTools();
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => resumedParentSessionId, getSessionFile: () => parentSessionFile } };

    const otherFileCtx = {
      cwd: dir,
      sessionManager: {
        getSessionId: () => parentSessionId,
        getSessionFile: () => otherParentSessionFile,
      },
    };
    for (const name of ["subagent_status", "subagent_stop", "subagent_steer"] as const) {
      const input = name === "subagent_steer"
        ? { id: interruptedId, message: "Continue remaining work" }
        : { id: interruptedId };
      await expect(
        tools.get(name)!.execute("other-parent-file", input, undefined, undefined, otherFileCtx),
      ).rejects.toThrow(`No subagent task found with id "${interruptedId}"`);
    }
    expect(subagentManager.get(interruptedId)).toBeUndefined();

    const result = await tools.get("subagent_steer")!.execute("steer-1", { id: interruptedId, message: "Continue remaining work" }, undefined, undefined, ctx);

    expect(result.content[0]?.text).toContain("already settled (failed); the message was sent as a Continuation Message");
    const details = result.details as { id: string; revivedFrom?: string; sessionId?: string };
    expect(details.revivedFrom).toBe(interruptedId);
    expect(details.sessionId).toBe(childSessionId);
    const continued = subagentManager.get(details.id)!;
    await continued.done;
    expect(continued.revivedFrom).toBe(interruptedId);
    // Legacy continuation.json budget/tools fields are ignored; the role's current config applies (ADR 0007).
    expect(continued).not.toHaveProperty("budget");
    expect(continued).not.toHaveProperty("tools");
    const argv = loggedEntries(logFile).find((entry) => entry.type === "argv")?.argv ?? [];
    expect(argv[argv.indexOf("--session") + 1]).toBe(join(sessionDir, "2026-12-08T00-00-00-000Z_" + childSessionId + ".jsonl"));
    expect(argv[argv.indexOf("--tools") + 1]).toBe("read,bash,grep,find,ls");
  });

  it("does not rehydrate a run that is not its own interrupted one", async () => {
    process.env.FAKE_PI_SETTLE_AFTER_PROMPT = "1";
    const agentDir = mkdtempSync(join(tmpdir(), "steer-rehydrate-guard-agent-"));
    dirs.push(agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const runDir = mkdtempSync(join(subagentOrphanDir(), "run-12346-"));
    dirs.push(runDir);
    writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "running", steps: [{ agent: "explore", status: "running" }] }));
    writeFileSync(join(runDir, "continuation.json"), JSON.stringify({ taskId: "sub_live00000001", parentSessionId: "steer-rehydrate-guard", sessionId: "sub_abcdefabcdef", description: "live", cwd: runDir }));
    const tools = registerTools();
    const ctx = { cwd: runDir, sessionManager: { getSessionId: () => "steer-rehydrate-guard" } };
    await expect(tools.get("subagent_steer")!.execute("steer-1", { id: "sub_live00000001", message: "Continue remaining work" }, undefined, undefined, ctx)).rejects.toThrow('No subagent task found with id "sub_live00000001"');
    expect(subagentManager.get("sub_live00000001")).toBeUndefined();

    // Another parent session cannot continue it either, even once the reaper marked it interrupted.
    writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "failed", partial: true, limitReason: "interrupted", steps: [{ agent: "explore", status: "failed" }] }));
    const fileCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionFile: () => join(runDir, "owner.jsonl") } };
    await expect(tools.get("subagent_status")!.execute("legacy", { id: "sub_live00000001" }, undefined, undefined, fileCtx)).rejects.toThrow('No subagent task found with id "sub_live00000001"');
    expect(subagentManager.get("sub_live00000001")).toBeUndefined();
    await expect(tools.get("subagent_steer")!.execute("steer-2", { id: "sub_live00000001", message: "Continue remaining work" }, undefined, undefined, { ...ctx, sessionManager: { getSessionId: () => "other-parent" } })).rejects.toThrow('No subagent task found with id "sub_live00000001"');
  });

  it("serializes concurrent steering and acknowledges each message separately", async () => {
    process.env.FAKE_PI_DELAY_FIRST_DELIVERY = "1";
    const { tools, ctx, logFile, taskId } = await launchFake("ordered", "steer-ordered-parent");
    const steer = (message: string, callId: string) => tools.get("subagent_steer")!.execute(
      callId, { id: taskId, message }, undefined, undefined, ctx,
    );

    const first = steer("first guidance", "steer-first");
    const second = steer("second guidance", "steer-second");
    await waitFor(() => loggedEntries(logFile).filter((entry) => entry.type === "steer").length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(loggedEntries(logFile).filter((entry) => entry.type === "steer")).toHaveLength(1);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.details).toMatchObject({ steerDisposition: "delivered" });
    expect(secondResult.details).toMatchObject({ steerDisposition: "delivered" });
    const commands = loggedEntries(logFile).filter((entry) => entry.type === "steer");
    expect(commands).toHaveLength(2);
    expect(commands[0]?.message).toContain("first guidance");
    expect(commands[1]?.message).toContain("second guidance");
  });

  it("returns queued without claiming delivery when no user message is observed", async () => {
    process.env.FAKE_PI_SKIP_DELIVERY = "1";
    const { tools, ctx, taskId } = await launchFake("queued", "steer-queued-parent");

    const result = await tools.get("subagent_steer")!.execute(
      "steer-queued", { id: taskId, message: "guidance without an ack" }, undefined, undefined, ctx,
    );

    expect(result.content[0]?.text).toContain("queued");
    expect(result.content[0]?.text).toContain("may not have consumed");
    expect(result.details).toMatchObject({ id: taskId, status: "running", steerDisposition: "queued" });
  }, 7_000);

  it("does not let another parent session steer the task", async () => {
    const { tools, ctx, logFile, taskId } = await launchFake("ownership", "steer-owner");
    await waitFor(() => loggedEntries(logFile).some((entry) => entry.type === "prompt"));

    await expect(tools.get("subagent_steer")!.execute(
      "steer-foreign",
      { id: taskId, message: "foreign guidance" },
      undefined,
      undefined,
      { ...ctx, sessionManager: { getSessionId: () => "foreign-parent" } },
    )).rejects.toThrow(`No subagent task found with id "${taskId}"`);
    expect(loggedEntries(logFile).filter((entry) => entry.type === "steer")).toHaveLength(0);
  });

  it("surfaces an RPC rejection without retrying", async () => {
    process.env.FAKE_PI_REJECT_STEER = "1";
    const { tools, ctx, logFile, taskId } = await launchFake("rejected", "steer-rejected-parent");

    await expect(tools.get("subagent_steer")!.execute(
      "steer-rejected", { id: taskId, message: "do not retry" }, undefined, undefined, ctx,
    )).rejects.toThrow("steering rejected by fake Pi");
    expect(loggedEntries(logFile).filter((entry) => entry.type === "steer")).toHaveLength(1);
  });

  it("rejects an unacknowledged steer when the parent stops the task", async () => {
    process.env.FAKE_PI_IGNORE_STEER = "1";
    const { tools, ctx, logFile, taskId } = await launchFake("stop-race", "steer-stop-parent");
    const steering = tools.get("subagent_steer")!.execute(
      "steer-stop", { id: taskId, message: "wait for a response" }, undefined, undefined, ctx,
    );
    await waitFor(() => loggedEntries(logFile).some((entry) => entry.type === "steer"));

    await tools.get("subagent_stop")!.execute("stop-steer", { id: taskId }, undefined, undefined, ctx);

    await expect(steering).rejects.toThrow("Subagent is stopping.");
    expect(loggedEntries(logFile).filter((entry) => entry.type === "steer")).toHaveLength(1);
  });

  it("fails a steer when the child exits instead of acknowledging it", async () => {
    process.env.FAKE_PI_EXIT_ON_STEER = "1";
    const { tools, ctx, logFile, taskId } = await launchFake("exit-race", "steer-exit-parent");

    await expect(tools.get("subagent_steer")!.execute(
      "steer-exit", { id: taskId, message: "exit before the response" }, undefined, undefined, ctx,
    )).rejects.toThrow(/Subagent Pi process exited .*exit 23/);
    expect(loggedEntries(logFile).filter((entry) => entry.type === "steer")).toHaveLength(1);
  });

  it("reports handled when Pi consumes the steer through an input handler", async () => {
    process.env.FAKE_PI_HANDLE_STEER = "1";
    const { tools, ctx, taskId } = await launchFake("handled", "steer-handled-parent");

    const result = await tools.get("subagent_steer")!.execute(
      "steer-handled", { id: taskId, message: "handled guidance" }, undefined, undefined, ctx,
    );

    expect(result.content[0]?.text).toBe(`Steering handled by ${taskId}.`);
    expect(result.details).toMatchObject({ id: taskId, status: "running", steerDisposition: "handled" });
  });

  it("rejects an in-flight steer when the child settles before acknowledging it", async () => {
    process.env.FAKE_PI_SETTLE_ON_STEER = "1";
    process.env.FAKE_PI_HOLD_EXIT = "1";
    const { tools, ctx, taskId } = await launchFake("settle-ack-race", "steer-settle-ack-parent");

    await expect(tools.get("subagent_steer")!.execute(
      "steer-settle-ack", { id: taskId, message: "race with settlement" }, undefined, undefined, ctx,
    )).rejects.toThrow(/settled before .*acknowledged/);
  });

  it("does not match a late delivery to a second steer with identical text", async () => {
    process.env.FAKE_PI_LATE_FIRST_DELIVERY = "1";
    process.env.FAKE_PI_SKIP_SECOND_DELIVERY = "1";
    const { tools, ctx, logFile, taskId } = await launchFake("duplicate", "steer-duplicate-parent");
    const steer = (callId: string) => tools.get("subagent_steer")!.execute(
      callId, { id: taskId, message: "same guidance" }, undefined, undefined, ctx,
    );

    const first = await steer("steer-duplicate-first");
    const second = await steer("steer-duplicate-second");

    expect(first.details).toMatchObject({ steerDisposition: "queued" });
    expect(second.details).toMatchObject({ steerDisposition: "queued" });
    const commands = loggedEntries(logFile).filter((entry) => entry.type === "steer");
    expect(commands).toHaveLength(2);
    expect(commands[0]?.message).not.toBe(commands[1]?.message);
  }, 10_000);

  it("rejects steering after agent_settled even before process close", async () => {
    process.env.FAKE_PI_SETTLE_AFTER_PROMPT = "1";
    process.env.FAKE_PI_HOLD_EXIT = "1";
    const { tools, ctx, logFile, taskId } = await launchFake("settled", "steer-settled-parent");
    // stdin closes only after the parent has processed agent_settled.
    await waitFor(() => loggedEntries(logFile).some((entry) => entry.type === "stdin_end"));

    await expect(tools.get("subagent_steer")!.execute(
      "steer-after-settled", { id: taskId, message: "too late" }, undefined, undefined, ctx,
    )).rejects.toThrow(/no longer running/);
    await subagentManager.get(taskId)?.done;
    expect(loggedEntries(logFile).filter((entry) => entry.type === "steer")).toHaveLength(0);
  });
});
