import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFakePiScript } from "./test-helpers/fake-pi.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import register, { subagentManager } from "./subagent.js";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

// Host contract (ADR 0002, docs/adr/0002-budget-per-async-run.md).
//
// An external RPC host (pi-subagents and the like) observes a subagent task through exactly three
// surfaces, and these tests pin only those:
//   1. `<asyncDir>/status.json` in the retention-managed run directory,
//   2. the `details` object of the `subagent` / `subagent_steer` tool results,
//   3. the `subagent-notify` custom message delivered through `sendMessage`.
// Fields may be added; the pinned fields, their names, and their meanings may not change.

type Mode = "idle" | "turns";
type Ctx = { sessionManager: { getSessionId: () => string } };
type Tool = { name?: string; execute: (id: string, input: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: Ctx) => Promise<{ content: { type: string; text: string }[]; details: Record<string, unknown> }> };

const SESSION = "host-contract-test";

function sessionDirFor(dir: string) {
  return join(dir, "sessions", "--" + resolve(dir).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
}

// A stand-in for `pi --mode rpc`: writes the session file, emits agent_start, then either
// ("turns") emits one assistant turn every 20 ms until it is killed, or ("idle") emits a single
// turn once the `release` file exists.
function writeFakePi(dir: string, mode: Mode) {
  const release = join(dir, "release");
  mkdirSync(sessionDirFor(dir), { recursive: true });
  const child = writeFakePiScript(dir, [
    'const args = process.argv;',
    'const id = args[args.indexOf(args.includes("--session") ? "--session" : "--session-id") + 1];',
    'const file = args.includes("--session") ? id : ' + JSON.stringify(sessionDirFor(dir) + "/") + ' + "test_" + id + ".jsonl";',
    'fs.writeFileSync(file, "{}\\n");',
    'emit({ type: "agent_start" });',
    'const turn = (n) => { if (n > 1) emit({ type: "turn_start" }); emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "turn " + n }], usage: { input: 1, output: 1, cost: { total: 0 }, totalTokens: 2 } } }); };',
    'if (' + JSON.stringify(mode) + ' === "turns") { let n = 0; setInterval(() => turn(++n), 20); }',
    'else { const t = setInterval(() => { if (!fs.existsSync(' + JSON.stringify(release) + ')) return; clearInterval(t); turn(1); setTimeout(() => process.exit(0), 50); }, 20); }',
    'process.stdin.on("data", (chunk) => { for (const line of chunk.toString().split("\\n")) { if (!line.trim()) continue; const c = JSON.parse(line); if (c.type === "prompt") emit({ type: "response", id: c.id, command: "prompt", success: true, data: { disposition: "started" } }); else if (c.type === "steer") emit({ type: "response", id: c.id, command: "steer", success: true, data: { disposition: "queued" } }); } });',
  ]);
  return { child, release };
}

function harness() {
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, (event: unknown, ctx: Ctx) => unknown>();
  const sendMessage = vi.fn();
  register({
    registerTool: (tool: Tool) => tools.set(String(tool.name), tool),
    on: (event: string, handler: (event: unknown, ctx: Ctx) => unknown) => handlers.set(event, handler),
    sendMessage,
  } as never);
  return { tools, handlers, sendMessage, ctx: { sessionManager: { getSessionId: () => SESSION } } as Ctx };
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  // Kill children first: on Windows a live child still holds its files open.
  await subagentManager.clearSession(SESSION);
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});

async function launch(h: ReturnType<typeof harness>, dir: string, extra: Record<string, unknown> = {}) {
  const { execute } = h.tools.get("subagent")!;
  const result = await execute("call", { agent: "explore", task: "Read the fixture", description: "Read the fixture", cwd: dir, ...extra }, undefined, undefined, h.ctx);
  return result.details as { id: string; runId: string; asyncId: string; asyncDir: string; sessionId: string } & Record<string, unknown>;
}

function statusOf(asyncDir: string) {
  return JSON.parse(readFileSync(join(asyncDir, "status.json"), "utf8")) as { state: string; steps: Array<{ agent: string; sessionFile: string }> } & Record<string, unknown>;
}

async function setup(mode: Mode) {
  const dir = mkdtempSync(join(tmpdir(), "subagent-host-contract-"));
  const { child, release } = writeFakePi(dir, mode);
  vi.stubEnv("PI_CLI_JS", child);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  const h = harness();
  await h.handlers.get("session_start")?.({}, h.ctx);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return { dir, release, ...h };
}

const LAUNCH_FIELDS = { status: "running", mode: "single", results: [] };

function expectContinuationDetails(
  actual: Record<string, unknown>,
  prior: { runId: string; sessionId: string },
  sessionFile?: string,
) {
  expect(actual).toMatchObject({
    ...LAUNCH_FIELDS,
    agent: "explore",
    description: "Continue Read the fixture",
    sessionId: prior.sessionId,
    sessionFile,
    revivedFrom: prior.runId,
  });
}

it("1+2+3 · a completed run publishes the pinned status.json, details and notice, keyed on one stable id", async () => {
  const h = await setup("idle");
  const details = await launch(h, h.dir);
  cleanup.push(() => rmSync(details.asyncDir, { recursive: true, force: true }));
  expect(details).toMatchObject({ ...LAUNCH_FIELDS, agent: "explore", description: "Read the fixture", asyncId: details.id, runId: details.id });
  expect(details).not.toHaveProperty("sessionFile");
  expect(details.asyncDir).toBeTruthy();

  await vi.waitFor(() => {
    const status = statusOf(details.asyncDir);
    expect(status.state).toBe("running");
    expect(status.steps[0]?.agent).toBe("explore");
    expect(status.steps[0]?.sessionFile).toBe(resolve(status.steps[0]?.sessionFile ?? ""));
  }, { timeout: 3000 });

  writeFileSync(h.release, "");
  await subagentManager.get(details.id)?.done;

  expect(statusOf(details.asyncDir)).toMatchObject({ state: "complete", steps: [{ agent: "explore" }] });
  await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
  const notice = h.sendMessage.mock.calls[0]![0] as { customType: string; details: Record<string, unknown>; content: string };
  expect(notice).toMatchObject({ customType: "subagent-notify", details: { id: details.id, status: "succeeded" } });
  expect(notice.content.split("\n").slice(0, 3)).toEqual([
    `Background task completed: **${details.id}**`,
    "Retention-managed async directory: " + details.asyncDir,
    "Session file: " + statusOf(details.asyncDir).steps[0]?.sessionFile,
  ]);
});

it("2 · a live steer keeps the launch id and the notice carries the same id", async () => {
  const h = await setup("idle");
  const details = await launch(h, h.dir);
  cleanup.push(() => rmSync(details.asyncDir, { recursive: true, force: true }));
  await vi.waitFor(() => expect(statusOf(details.asyncDir).state).toBe("running"), { timeout: 3000 });

  const steer = await h.tools.get("subagent_steer")!.execute("steer", { id: details.id, message: "Keep going" }, undefined, undefined, h.ctx);
  expect(steer.details).toMatchObject({ id: details.id });

  writeFileSync(h.release, "");
  await subagentManager.get(details.id)?.done;
  await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
  expect((h.sendMessage.mock.calls[0]![0] as { details: { id: string } }).details.id).toBe(details.id);
});

it("4 · hitting the turn limit is a resumable failure: state failed, partial, limitReason, flags", async () => {
  const h = await setup("turns");
  mkdirSync(join(h.dir, "agents"), { recursive: true });
  writeFileSync(join(h.dir, "agents", "explore.md"), "---\nmaxTurns: 1\n---\n");
  const details = await launch(h, h.dir);
  cleanup.push(() => rmSync(details.asyncDir, { recursive: true, force: true }));
  await subagentManager.get(details.id)?.done;

  expect(statusOf(details.asyncDir)).toMatchObject({
    state: "failed",
    partial: true,
    limitReason: "max_turns",
    turnBudgetExceeded: true,
    steps: [{ agent: "explore" }],
  });
  expect(subagentManager.get(details.id)?.output).toContain(`subagent_steer({ id: "${details.id}", message: "Continue remaining work" })`);
  await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(1));
  const notice = h.sendMessage.mock.calls[0]![0] as { customType: string; details: Record<string, unknown>; content: string };
  expect(notice.details).toMatchObject({ id: details.id, status: "failed" });
  expect(notice.content.split("\n")[0]).toBe(`Background task failed: **${details.id}**`);
});

it("4 · a user stop is state stopped with no limit flags", async () => {
  const h = await setup("idle");
  const details = await launch(h, h.dir);
  cleanup.push(() => rmSync(details.asyncDir, { recursive: true, force: true }));
  await vi.waitFor(() => expect(statusOf(details.asyncDir).state).toBe("running"), { timeout: 3000 });
  await h.handlers.get("session_shutdown")?.({ reason: "quit" }, h.ctx);

  const status = statusOf(details.asyncDir);
  expect(status.state).toBe("stopped");
  expect(status).not.toHaveProperty("limitReason");
  expect(status).not.toHaveProperty("partial");
});

it("5 · a continuation message to a settled task starts a new run in a new directory, linked by revivedFrom", async () => {
  const h = await setup("idle");
  const first = await launch(h, h.dir);
  cleanup.push(() => rmSync(first.asyncDir, { recursive: true, force: true }));
  await vi.waitFor(() => expect(statusOf(first.asyncDir).state).toBe("running"), { timeout: 3000 });
  writeFileSync(h.release, "");
  await subagentManager.get(first.id)?.done;
  rmSync(h.release);

  const steer = await h.tools.get("subagent_steer")!.execute("steer", { id: first.id, message: "Continue remaining work" }, undefined, undefined, h.ctx);
  const second = steer.details as unknown as typeof first & { revivedFrom?: string };
  cleanup.push(() => rmSync(second.asyncDir, { recursive: true, force: true }));
  expectContinuationDetails(second, first, statusOf(first.asyncDir).steps[0]?.sessionFile);
  expect(second.runId).not.toBe(first.runId);
  expect(second.asyncDir).not.toBe(first.asyncDir);

  await vi.waitFor(() => expect(statusOf(second.asyncDir).state).toBe("running"), { timeout: 3000 });
  writeFileSync(h.release, "");
  await subagentManager.get(second.id)?.done;
  expect(statusOf(second.asyncDir).state).toBe("complete");
  await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalledTimes(2));

  rmSync(h.release);
  const steerAgain = await h.tools.get("subagent_steer")!.execute("steer-again", { id: second.id, message: "Continue once more" }, undefined, undefined, h.ctx);
  const third = steerAgain.details as unknown as typeof first & { revivedFrom?: string };
  cleanup.push(() => rmSync(third.asyncDir, { recursive: true, force: true }));
  expectContinuationDetails(third, second, statusOf(first.asyncDir).steps[0]?.sessionFile);
  await vi.waitFor(() => expect(statusOf(third.asyncDir).state).toBe("running"), { timeout: 3000 });
  writeFileSync(h.release, "");
  await subagentManager.get(third.id)?.done;
});
it("6 · continuing a task that hit its limit runs the same child session with a fresh budget and links the runs", async () => {
  const h = await setup("turns");
  mkdirSync(join(h.dir, "agents"), { recursive: true });
  writeFileSync(join(h.dir, "agents", "explore.md"), "---\nmaxTurns: 1\n---\n");
  const first = await launch(h, h.dir);
  cleanup.push(() => rmSync(first.asyncDir, { recursive: true, force: true }));
  await subagentManager.get(first.id)?.done;
  expect(statusOf(first.asyncDir)).toMatchObject({ state: "failed", limitReason: "max_turns" });

  const steer = await h.tools.get("subagent_steer")!.execute("steer", { id: first.id, message: "Continue remaining work" }, undefined, undefined, h.ctx);
  const second = steer.details as unknown as typeof first & { revivedFrom?: string };
  cleanup.push(() => rmSync(second.asyncDir, { recursive: true, force: true }));
  expectContinuationDetails(second, first, statusOf(first.asyncDir).steps[0]?.sessionFile);
  expect((steer.content[0] as { text: string }).text).toContain("New task ID: " + second.id);

  // The continuation re-applies the role document's budgets to the new run: one fresh turn.
  await subagentManager.get(second.id)?.done;
  expect(statusOf(second.asyncDir)).toMatchObject({
    state: "failed",
    partial: true,
    limitReason: "max_turns",
    turnBudgetExceeded: true,
    revivedFrom: first.runId,
  });
  expect(subagentManager.get(second.id)?.output).toContain('subagent_steer({ id: "' + second.id + '", message: "Continue remaining work" })');
});

