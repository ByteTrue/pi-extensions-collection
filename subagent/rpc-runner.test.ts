import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProcessSupervisor, type ProcessLiveness, type ProcessOsAdapter } from "../shared/process-supervision.js";
import {
  createRpcRunner,
  type ProgressDetails,
  type RpcRunRequest,
  type SubagentRunControl,
} from "./rpc-runner.js";
import { createInMemoryRpcAdapter, type InMemoryRpcAdapter } from "./test-helpers/in-memory-rpc.js";

function assistantMessage(text: string, stopReason = "stop", extra: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason,
    ...extra,
  };
}

function deliveredResultPath(output: string): string {
  const match = /^Complete subagent report \((\d+) characters\): (.+)\nRead this file for the complete, untruncated result\.$/.exec(output);
  expect(match).not.toBeNull();
  return match![2]!;
}

interface FakeOsControls {
  os: ProcessOsAdapter;
  signals: Array<{ target: "pid" | "group"; pid: number; sig: NodeJS.Signals }>;
  execCalls: Array<{ file: string; args: string[] }>;
  setGroupProbe(pid: number, state: ProcessLiveness): void;
  setProbe(pid: number, state: ProcessLiveness): void;
  onExecFile?: (file: string, args: string[]) => Promise<string>;
}

function createFakeOs(platform: NodeJS.Platform = "linux"): FakeOsControls {
  const probes = new Map<number, ProcessLiveness>();
  const groupProbes = new Map<number, ProcessLiveness>();
  const signals: FakeOsControls["signals"] = [];
  const execCalls: FakeOsControls["execCalls"] = [];
  const controls: FakeOsControls = {
    signals,
    execCalls,
    setProbe(pid, state) {
      probes.set(pid, state);
    },
    setGroupProbe(pid, state) {
      groupProbes.set(pid, state);
    },
    os: {
      platform,
      pid: 4000,
      now: () => Date.now(),
      uptimeSeconds: () => 120,
      probe: (pid) => probes.get(pid) ?? "dead",
      probeGroup: (pid) => groupProbes.get(pid) ?? "dead",
      signal: (pid, sig) => {
        signals.push({ target: "pid", pid, sig });
      },
      signalGroup: (pid, sig) => {
        signals.push({ target: "group", pid, sig });
      },
      execFile: async (file, args) => {
        execCalls.push({ file, args });
        if (controls.onExecFile) return controls.onExecFile(file, args);
        return "";
      },
      spawnDetached: () => {},
      readProcFile: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      sleep: async () => {},
    },
  };
  return controls;
}

const tempRoots: string[] = [];
function makeRoot(prefix = "rpc-runner-"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

function makeRequest(overrides: Partial<RpcRunRequest> = {}): RpcRunRequest {
  return {
    cwd: makeRoot("rpc-cwd-"),
    prompt: "do work",
    config: {},
    runId: "run-1",
    agent: "tester",
    promptSummary: "do work",
    sessionId: "sub_test1234",
    ...overrides,
  };
}

function makeHarness(opts: {
  platform?: NodeJS.Platform;
  resultRoot?: string;
  resolveCli?: () => { command: string; args: string[] };
  activeChildren?: Map<number, number | undefined>;
} = {}) {
  const root = makeRoot("rpc-state-");
  const fakeOs = createFakeOs(opts.platform ?? "linux");
  const supervisor = createProcessSupervisor({ stateRoot: root, os: fakeOs.os });
  const rpc = createInMemoryRpcAdapter();
  const activeChildren = opts.activeChildren ?? new Map<number, number | undefined>();
  const resultRoot = opts.resultRoot ?? join(root, "results");
  if (!opts.resultRoot) mkdirSync(resultRoot, { recursive: true });
  const runner = createRpcRunner({
    processAdapter: rpc.adapter,
    supervisor,
    resultRoot,
    resolveCli: opts.resolveCli ?? (() => ({ command: "pi-fake", args: [] })),
    activeChildren,
  });
  return { root, fakeOs, supervisor, rpc, runner, activeChildren };
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("rpc-runner launch contract", () => {
  it("guards PI_SUBAGENT_CHILD=1, validates session ids before spawn, and builds rpc args", async () => {
    const { runner, rpc } = makeHarness();

    await expect(
      runner.run(makeRequest({ config: { continueSession: "bad;rm -rf /" } })),
    ).rejects.toThrow(/continuation session/i);
    await expect(
      runner.run(makeRequest({ config: { sessionId: "bad id" } })),
    ).rejects.toThrow(/session id/i);
    expect(rpc.spawns).toHaveLength(0);

    const runPromise = runner.run(makeRequest({
      config: {
        name: "my task",
        sessionId: "sub_123",
        model: "openai/gpt-4o:off",
        thinking: "off",
        tools: ["read", "grep"],
        env: { PI_SUBAGENT_CHILD: "0", EXTRA_VAR: "ok" },
      },
    }));
    const child = rpc.latest();
    expect(child.spec.args).toEqual([
      "--mode", "rpc",
      "--name", "my task",
      "--session-id", "sub_123",
      "--model", "openai/gpt-4o:off",
      "--tools", "read,grep",
    ]);
    expect(child.spec.env.PI_SUBAGENT_CHILD).toBe("1");
    expect(child.spec.env.EXTRA_VAR).toBe("ok");

    child.writeEvent({ type: "message_end", message: assistantMessage("done") });
    child.emitClose(0);
    const result = await runPromise;
    expect(result).toMatchObject({ output: "done", failed: false });
    expect(result.progress.final).toBe(true);
    expect(result.progress.run.status).toBe("succeeded");

    const resumePromise = runner.run(makeRequest({
      config: { continueSession: "sub_123", continueSessionFile: "/tmp/file.jsonl", thinking: "high", tools: [] },
    }));
    const resumed = rpc.latest();
    expect(resumed.spec.args).toEqual([
      "--mode", "rpc",
      "--session", "/tmp/file.jsonl",
      "--thinking", "high",
      "--no-tools",
    ]);
    resumed.emitClose(0);
    await resumePromise;
  });

  describe("CLI resolution through runner.run", () => {
    const originalArgv = [...process.argv];
    const originalEnv = {
      PI_CLI_JS: process.env.PI_CLI_JS,
      PI_CODING_AGENT: process.env.PI_CODING_AGENT,
      PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
      PATH: process.env.PATH,
    };
    const originalBun = Object.getOwnPropertyDescriptor(process.versions, "bun");
    let dir: string;

    beforeEach(() => {
      dir = makeRoot("rpc-cli-");
      process.argv[1] = join(dir, "missing.js");
      process.env.PI_PACKAGE_DIR = join(dir, "empty-pi-package");
      delete process.env.PI_CLI_JS;
      delete process.env.PI_CODING_AGENT;
    });

    afterEach(() => {
      process.argv = [...originalArgv];
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (originalBun) Object.defineProperty(process.versions, "bun", originalBun);
      else Reflect.deleteProperty(process.versions, "bun");
    });

    function makeEntry(...segments: string[]): string {
      const path = join(dir, ...segments);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
      return path;
    }

    function makePiPackage(rootRel: string[], binRel = "dist/bundle/cli.js") {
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

    function makeDefaultResolverHarness() {
      const root = makeRoot("rpc-cli-state-");
      const rpc = createInMemoryRpcAdapter();
      const runner = createRpcRunner({
        processAdapter: rpc.adapter,
        supervisor: createProcessSupervisor({ stateRoot: root, os: createFakeOs().os }),
        resultRoot: join(root, "results"),
        activeChildren: new Map(),
      });
      return { runner, rpc };
    }

    async function resolveViaSpawn(runner: ReturnType<typeof makeDefaultResolverHarness>["runner"], rpc: InMemoryRpcAdapter) {
      const runPromise = runner.run(makeRequest({ cwd: dir }));
      const child = rpc.latest();
      const resolved = { command: child.spec.command, args: child.spec.args.slice(0, -2) };
      child.emitClose(0);
      await runPromise;
      return resolved;
    }

    it("resolves PI_CLI_JS, rejects missing overrides, and rejects directories", async () => {
      const { runner, rpc } = makeDefaultResolverHarness();
      process.argv[1] = makeEntry("resources", "pi-runtime", "dist", "cli.js");
      const override = makeEntry("override", "cli.cjs");
      process.env.PI_CLI_JS = override;
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [override] });

      const missing = join(dir, "missing-override.js");
      process.env.PI_CLI_JS = missing;
      await expect(runner.run(makeRequest({ cwd: dir }))).rejects.toThrow(`PI_CLI_JS missing: ${missing}`);

      const directory = join(dir, "a-dir");
      mkdirSync(directory);
      process.env.PI_CLI_JS = directory;
      await expect(runner.run(makeRequest({ cwd: dir }))).rejects.toThrow(`PI_CLI_JS missing: ${directory}`);
    });

    it("resolves embedded cli.js, rpc-entry.js, .bin/pi symlink, PI_PACKAGE_DIR, self-contained, Bun, and fails clearly otherwise", async (context) => {
      const { runner, rpc } = makeDefaultResolverHarness();
      const globalBin = dirname(makeEntry("global-bin", "pi"));
      process.env.PATH = globalBin;

      const embedded = makeEntry("node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
      process.argv[1] = embedded;
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [embedded] });

      const { pkgRoot, cliPath } = makePiPackage(["release", "node_modules", "@earendil-works", "pi-coding-agent"]);
      const rpcEntry = join(pkgRoot, "dist", "bundle", "rpc-entry.js");
      writeFileSync(rpcEntry, "");
      process.argv[1] = rpcEntry;
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [cliPath] });

      // Corrupt package.json in parent dir is skipped cleanly without throwing a parse error.
      const brokenPkg = join(dir, "broken-pkg");
      mkdirSync(brokenPkg, { recursive: true });
      writeFileSync(join(brokenPkg, "package.json"), "{broken");
      const insideBroken = makeEntry("broken-pkg", "nested", "host.js");
      process.argv[1] = insideBroken;
      process.env.PI_PACKAGE_DIR = pkgRoot;
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [cliPath] });

      // Host with no argv[1] falls back to PI_PACKAGE_DIR.
      process.argv.splice(1, 1);
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [cliPath] });

      // Self-contained executable & Bun executable.
      process.argv[1] = process.execPath;
      process.env.PI_CODING_AGENT = "true";
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [] });

      Object.defineProperty(process.versions, "bun", { configurable: true, value: "1.0.0" });
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [] });
      Reflect.deleteProperty(process.versions, "bun");
      delete process.env.PI_CODING_AGENT;

      // Actionable failure when no entry resolves.
      process.env.PI_PACKAGE_DIR = join(dir, "empty-pi-package");
      process.argv[1] = makeEntry("entry-not-js");
      await expect(runner.run(makeRequest({ cwd: dir }))).rejects.toThrow(
        "Cannot resolve Pi CLI entry from the current process; set PI_CLI_JS to the Pi cli.js path",
      );

      // .bin/pi symlink resolution (skip only if Windows refuses symlink creation).
      const binDir = join(dir, "release", "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      const binLink = join(binDir, "pi");
      try {
        symlinkSync(cliPath, binLink);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === "win32" && ["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(code ?? "")) {
          context.skip(`Windows cannot create file symlinks (${code})`);
          return;
        }
        throw error;
      }
      process.argv[1] = binLink;
      expect(await resolveViaSpawn(runner, rpc)).toEqual({ command: process.execPath, args: [cliPath] });
    });
  });
});

describe("rpc-runner event reduction and oversized framing", () => {
  it("reduces streaming events into a single RunState and ignores non-JSON lines", async () => {
    const { runner, rpc } = makeHarness();
    const updates: ProgressDetails[] = [];
    const runPromise = runner.run(makeRequest({ onProgress: (progress) => updates.push(progress) }));
    const child = rpc.latest();

    child.writeRaw("not json at all\n");
    child.writeRaw("{malformed json\n");
    child.writeEvent({ type: "agent_start" });
    child.writeEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Thinking..." } });
    child.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello" } });
    child.writeEvent({ type: "tool_execution_start", toolCallId: "call_1", toolName: "read", args: { path: "src/index.ts" } });
    child.writeEvent({ type: "tool_execution_end", toolCallId: "call_1", isError: false });
    child.writeEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Final answer" }],
        usage: { input: 100, output: 50, cost: { total: 0.002 }, totalTokens: 150 },
        model: "gpt-4o",
      },
    });
    child.writeEvent({ type: "agent_end" });
    // Before close, agent_end does not settle the run.
    expect(updates.at(-1)?.run.status).toBe("running");
    expect(updates.at(-1)?.run.finishedAt).toBeUndefined();

    child.emitClose(0);
    const result = await runPromise;
    expect(result).toMatchObject({ output: "Final answer", failed: false });
    expect(result.progress.run).toMatchObject({
      status: "succeeded",
      finalText: "Final answer",
      thinkingTail: "",
      textTail: "Final answer",
      model: "gpt-4o",
      usage: { input: 100, output: 50, cost: 0.002, ctxTokens: 150, turns: 1 },
    });
    expect(result.progress.run.tools).toEqual([
      expect.objectContaining({ id: "call_1", name: "read", status: "succeeded", finishedAt: expect.any(Number) }),
    ]);
  });

  it("handles oversized events, fragmented CRLF frames, EOF without newline, and many events per chunk", async () => {
    const { runner, rpc } = makeHarness();

    // Fragmented oversized CRLF event before final report.
    const p1 = runner.run(makeRequest());
    const c1 = rpc.latest();
    const oversized = JSON.stringify({ type: "turn_end", padding: "x".repeat(1024 * 1024) }) + "\r\n";
    const finalLine = JSON.stringify({ type: "message_end", message: assistantMessage("complete answer") }) + "\r\n";
    c1.writeRaw(oversized.slice(0, 700_000));
    c1.writeRaw(oversized.slice(700_000) + finalLine);
    c1.emitClose(0);
    expect(await p1).toMatchObject({ output: "complete answer", failed: false });

    // Oversized tool_execution_end settles matching tool trace.
    const p2 = runner.run(makeRequest());
    const c2 = rpc.latest();
    c2.writeEvent({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: {} });
    c2.writeEvent({ type: "tool_execution_end", toolCallId: "read-1", isError: true, padding: "x".repeat(1024 * 1024) });
    c2.writeEvent({ type: "message_end", message: assistantMessage("after tool") });
    c2.emitClose(0);
    const r2 = await p2;
    expect(r2).toMatchObject({ output: "after tool", failed: false });
    expect(r2.progress.run.tools[0]).toMatchObject({ id: "read-1", status: "failed", finishedAt: expect.any(Number) });

    // Oversized skipped event at EOF without newline.
    const p3 = runner.run(makeRequest());
    const c3 = rpc.latest();
    c3.writeEvent({ type: "message_end", message: assistantMessage("complete answer") });
    c3.writeRaw(JSON.stringify({ type: "turn_end", padding: "x".repeat(1024 * 1024) }));
    c3.emitClose(0);
    expect(await p3).toMatchObject({ output: "complete answer", failed: false });

    // Oversized tool result invalidates prior finalStop evidence.
    const p4 = runner.run(makeRequest());
    const c4 = rpc.latest();
    c4.writeEvent({ type: "message_end", message: assistantMessage("stale answer") });
    c4.writeEvent({ type: "agent_settled" });
    c4.writeEvent({ type: "message_end", message: { role: "toolResult", content: [] }, padding: "x".repeat(1024 * 1024) });
    c4.emitClose(1);
    const r4 = await p4;
    expect(r4.failed).toBe(true);
    expect(r4.progress.run.status).toBe("failed");
    expect(r4.progress.run.finalText).toBe("stale answer");

    // Many bounded events in one stdout chunk.
    const p5 = runner.run(makeRequest());
    const c5 = rpc.latest();
    const bigLine = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(60_000) }] },
    }) + "\n";
    c5.writeRaw(bigLine.repeat(20));
    c5.emitClose(0);
    const r5 = await p5;
    expect(r5.failed).toBe(false);
    expect(r5.progress.run.usage.turns).toBe(20);
  });

  it("handles assistant error/aborted stop reasons, retries, empty finals, and partial output", async () => {
    const { runner, rpc } = makeHarness();

    for (const stopReason of ["error", "aborted"] as const) {
      const p = runner.run(makeRequest());
      const c = rpc.latest();
      c.writeEvent({ type: "agent_start" });
      c.writeEvent({ type: "message_end", message: assistantMessage("partial answer", stopReason) });
      c.writeEvent({ type: "agent_end" });
      c.emitClose(0);
      const r = await p;
      expect(r.failed).toBe(true);
      expect(r.output).toContain("partial answer");
      expect(r.output).toContain(stopReason);
    }

    // Retry clears prior assistant error.
    const retryP = runner.run(makeRequest());
    const retryC = rpc.latest();
    retryC.writeEvent({ type: "message_end", message: assistantMessage("", "error", { errorMessage: "TRANSIENT" }) });
    retryC.writeEvent({ type: "agent_end" });
    retryC.writeEvent({ type: "message_end", message: assistantMessage("retry succeeded") });
    retryC.writeEvent({ type: "agent_settled" });
    retryC.emitClose(1);
    const retryR = await retryP;
    expect(retryR).toMatchObject({ output: "retry succeeded", failed: false });
    expect(retryR.progress.run.errorMessage).toBeUndefined();

    // Final empty response replaces earlier text.
    const emptyP = runner.run(makeRequest());
    const emptyC = rpc.latest();
    emptyC.writeEvent({ type: "message_end", message: assistantMessage("earlier") });
    emptyC.writeEvent({ type: "message_end", message: assistantMessage("") });
    emptyC.emitClose(0);
    expect(await emptyP).toMatchObject({ output: "", failed: false });

    // Nonzero exit without agent_settled preserves partial output and stderr.
    const failP = runner.run(makeRequest());
    const failC = rpc.latest();
    failC.writeEvent({ type: "agent_start" });
    failC.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "STREAMED_PARTIAL" } });
    failC.writeStderr("FATAL_REASON");
    failC.emitClose(9);
    const failR = await failP;
    expect(failR.failed).toBe(true);
    expect(failR.output).toContain("STREAMED_PARTIAL");
    expect(failR.output).toContain("FATAL_REASON");
  });
});

describe("rpc-runner UI dismissal, steering, and protocol races", () => {
  it("auto-dismisses every extension_ui_request as cancelled", async () => {
    const { runner, rpc } = makeHarness();
    const runPromise = runner.run(makeRequest());
    const child = rpc.latest();

    child.writeEvent({ type: "extension_ui_request", id: "ui-1", method: "select", title: "Pick", options: ["A", "B"] });
    child.writeEvent({ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "Sure?" });
    child.writeEvent({ type: "extension_ui_request", id: "ui-3", method: "notify", message: "heads up" });
    await vi.waitFor(() => expect(child.commands.filter((c) => c.type === "extension_ui_response")).toHaveLength(3));

    expect(child.commands.filter((c) => c.type === "extension_ui_response")).toEqual([
      { type: "extension_ui_response", id: "ui-1", cancelled: true },
      { type: "extension_ui_response", id: "ui-2", cancelled: true },
      { type: "extension_ui_response", id: "ui-3", cancelled: true },
    ]);
    child.writeEvent({ type: "message_end", message: assistantMessage("dismissed") });
    child.emitClose(0);
    expect(await runPromise).toMatchObject({ output: "dismissed", failed: false });
  });

  it("serializes steers, distinguishes delivered/handled/queued, and prevents late marker collisions", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { runner, rpc } = makeHarness();
    let control!: SubagentRunControl;
    const runPromise = runner.run(makeRequest({ onControl: (c) => { control = c; } }));
    const child = rpc.latest();

    await flushMicrotasks();
    expect(child.commands).toHaveLength(1);
    const promptCmd = child.commands[0]!;
    child.writeEvent({ type: "response", id: promptCmd.id, command: "prompt", success: true, data: { disposition: "started" } });

    const first = control.steer("same guidance");
    const second = control.steer("same guidance");
    await flushMicrotasks();
    expect(child.commands).toHaveLength(2);
    const steer1 = child.commands[1]!;
    expect(steer1.type).toBe("steer");
    expect(String(steer1.message)).toMatch(/^\[subagent-steer:steer-\d+\]\nsame guidance$/);

    // Second steer is serialized behind first.
    await vi.advanceTimersByTimeAsync(100);
    expect(child.commands).toHaveLength(2);

    // First steer is accepted but not delivered within 3s -> queued.
    child.writeEvent({ type: "response", id: steer1.id, command: "steer", success: true, data: { disposition: "queued" } });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(first).resolves.toBe("queued");

    // Second steer now sends with a distinct marker; late delivery of steer1 must NOT ack steer2.
    await flushMicrotasks();
    expect(child.commands).toHaveLength(3);
    const steer2 = child.commands[2]!;
    expect(steer2.message).not.toBe(steer1.message);
    child.writeEvent({ type: "response", id: steer2.id, command: "steer", success: true, data: { disposition: "queued" } });
    child.writeEvent({ type: "message_end", message: { role: "user", content: [{ type: "text", text: steer1.message }] } });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(second).resolves.toBe("queued");

    // Third steer delivers before 3s -> delivered.
    const third = control.steer("deliver now");
    await flushMicrotasks();
    expect(child.commands).toHaveLength(4);
    const steer3 = child.commands[3]!;
    child.writeEvent({ type: "response", id: steer3.id, command: "steer", success: true, data: { disposition: "queued" } });
    child.writeEvent({ type: "message_end", message: { role: "user", content: [{ type: "text", text: steer3.message }] } });
    await expect(third).resolves.toBe("delivered");

    // Fourth steer is handled by input handler -> handled.
    const fourth = control.steer("handle now");
    await flushMicrotasks();
    expect(child.commands).toHaveLength(5);
    const steer4 = child.commands[4]!;
    child.writeEvent({ type: "response", id: steer4.id, command: "steer", success: true, data: { disposition: "handled" } });
    await expect(fourth).resolves.toBe("handled");

    // Rejection without retry.
    const rejected = control.steer("reject me");
    await flushMicrotasks();
    expect(child.commands).toHaveLength(6);
    const steer5 = child.commands[5]!;
    child.writeEvent({ type: "response", id: steer5.id, command: "steer", success: false, error: "nope" });
    await expect(rejected).rejects.toThrow("nope");
    expect(child.commands).toHaveLength(6);

    // Settlement rejects in-flight steer and blocks later steers.
    const inFlight = control.steer("race settle");
    await flushMicrotasks();
    expect(child.commands).toHaveLength(7);
    child.writeEvent({ type: "agent_settled" });
    await expect(inFlight).rejects.toThrow(/settled before .*acknowledged/);
    await expect(control.steer("too late")).rejects.toThrow(/no longer running/);

    child.emitClose(0);
    await runPromise;
  });

  it("fails prompt rejections, handles prompt disposition=handled, preserves EPIPE terminal error, and kills on non-EPIPE stdin error", async () => {
    const { runner, rpc } = makeHarness();

    // Prompt RPC rejection aborts.
    const pReject = runner.run(makeRequest());
    const cReject = rpc.latest();
    await vi.waitFor(() => expect(cReject.commands).toHaveLength(1));
    cReject.writeEvent({ type: "response", id: cReject.commands[0]!.id, command: "prompt", success: false, error: "BAD_PROMPT" });
    await vi.waitFor(() => expect(cReject.killCalls.length).toBeGreaterThanOrEqual(0));
    cReject.emitClose(1);
    await expect(pReject).resolves.toMatchObject({ failed: true, output: "BAD_PROMPT" });

    // Prompt disposition handled closes stdin cleanly.
    const pHandled = runner.run(makeRequest());
    const cHandled = rpc.latest();
    await vi.waitFor(() => expect(cHandled.commands).toHaveLength(1));
    cHandled.writeEvent({ type: "response", id: cHandled.commands[0]!.id, command: "prompt", success: true, data: { disposition: "handled" } });
    await vi.waitFor(() => expect(cHandled.stdinEnded).toBe(true));
    cHandled.emitClose(0);
    await expect(pHandled).resolves.toMatchObject({ failed: false });

    // EPIPE on initial prompt write preserves terminal Pi error.
    const pEpipe = runner.run(makeRequest());
    const cEpipe = rpc.latest();
    cEpipe.failStdinWrite(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    cEpipe.writeEvent({ type: "message_end", message: assistantMessage("", "error", { errorMessage: "AUTH_FAILED" }) });
    cEpipe.emitClose(1);
    const rEpipe = await pEpipe;
    expect(rEpipe.failed).toBe(true);
    expect(rEpipe.output).toContain("AUTH_FAILED");
    expect(rEpipe.output).not.toContain("write EPIPE");

    // Non-EPIPE stdin error kills and drains child.
    const { runner: r2, rpc: rpc2, fakeOs } = makeHarness({ platform: "linux" });
    const pIo = r2.run(makeRequest());
    const cIo = rpc2.latest();
    let settled = false;
    void pIo.then(() => { settled = true; });
    cIo.stdin.emit("error", Object.assign(new Error("INPUT_FAILED"), { code: "EIO" }));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(fakeOs.signals.some((s) => s.target === "group" && s.sig === "SIGTERM")).toBe(true);
    cIo.emitClose(1);
    expect(await pIo).toMatchObject({ failed: true, output: "INPUT_FAILED" });
  });

  it("handles pre-aborted signals, spawn error cleanup, and unclosed pipes after exit", async () => {
    const { runner, rpc, supervisor, activeChildren } = makeHarness();

    // Pre-aborted signal never spawns.
    const aborted = new AbortController();
    aborted.abort();
    const pre = await runner.run(makeRequest({ signal: aborted.signal }));
    expect(pre).toMatchObject({ output: "cancelled", failed: true });
    expect(pre.progress.run.status).toBe("cancelled");
    expect(rpc.spawns).toHaveLength(0);

    // Spawn error unregisters active child, cleans journal, fails in-flight steer, and blocks later steers.
    let errControl!: SubagentRunControl;
    const errP = runner.run(makeRequest({ onControl: (c) => { errControl = c; } }));
    const errC = rpc.latest();
    expect(activeChildren.has(errC.handle.pid!)).toBe(true);
    const steerP = errControl.steer("before error");
    await flushMicrotasks();
    errC.emitError(new Error("ENOENT"));
    await expect(steerP).rejects.toThrow("ENOENT");
    await expect(errControl.steer("after error")).rejects.toThrow(/no longer running/);
    await expect(errP).resolves.toMatchObject({ failed: true, output: "ENOENT" });
    expect(activeChildren.has(errC.handle.pid!)).toBe(false);
    expect(existsSync(supervisor.subagentDir())).toBe(true);

    // Post-exit pipe grace window destroys stuck pipes and settles.
    const graceP = runner.run(makeRequest());
    const graceC = rpc.latest();
    graceC.writeEvent({ type: "message_end", message: assistantMessage("done") });
    graceC.emitExit(0);
    const graceR = await Promise.race([
      graceP,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("hung on unclosed pipe")), 1000)),
    ]);
    expect(graceR).toMatchObject({ failed: false, output: "done" });
  });
});

describe("rpc-runner watchdogs, kill escalation, cleanup, and 40 KB offloading", () => {
  it("enforces stall watchdog, pauses during tool execution, stops at agent_settled, and supports 0 to disable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { runner, rpc } = makeHarness();

    // Fires on silence.
    const stallP = runner.run(makeRequest({ config: { stallTimeoutMs: 300 } }));
    const stallC = rpc.latest();
    stallC.writeEvent({ type: "agent_start" });
    stallC.writeEvent({ type: "message_end", message: assistantMessage("working") });
    await vi.advanceTimersByTimeAsync(300);
    stallC.emitClose(1);
    const stallR = await stallP;
    expect(stallR.failed).toBe(true);
    expect(stallR.limit).toEqual({ reason: "stall", text: "stalled: no progress for 300ms (turns: 1)" });

    // Resets on streaming deltas and pauses during active tool execution.
    const toolP = runner.run(makeRequest({ config: { stallTimeoutMs: 300 } }));
    const toolC = rpc.latest();
    toolC.writeEvent({ type: "agent_start" });
    await vi.advanceTimersByTimeAsync(200);
    toolC.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } });
    await vi.advanceTimersByTimeAsync(200);
    toolC.writeEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
    await vi.advanceTimersByTimeAsync(1_000);
    toolC.writeEvent({ type: "tool_execution_end", toolCallId: "t1", isError: false });
    toolC.writeEvent({ type: "message_end", message: assistantMessage("tool done") });
    toolC.writeEvent({ type: "agent_settled" });
    await vi.advanceTimersByTimeAsync(1_000);
    toolC.emitClose(0);
    await expect(toolP).resolves.toMatchObject({ output: "tool done", failed: false });

    // stallTimeoutMs: 0 disables the watchdog.
    const offP = runner.run(makeRequest({ config: { stallTimeoutMs: 0 } }));
    const offC = rpc.latest();
    offC.writeEvent({ type: "agent_start" });
    await vi.advanceTimersByTimeAsync(60_000);
    offC.writeEvent({ type: "message_end", message: assistantMessage("still alive") });
    offC.emitClose(0);
    await expect(offP).resolves.toMatchObject({ output: "still alive", failed: false });
  });

  it("enforces maxTurns after the current turn finishes and timeoutMs without overriding agent_settled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { runner, rpc } = makeHarness();

    // Natural completion at exact maxTurns succeeds.
    const naturalP = runner.run(makeRequest({ config: { maxTurns: 1 } }));
    const naturalC = rpc.latest();
    naturalC.writeEvent({ type: "agent_start" });
    naturalC.writeEvent({ type: "message_end", message: assistantMessage("done") });
    naturalC.writeEvent({ type: "agent_end" });
    naturalC.emitClose(0);
    await expect(naturalP).resolves.toMatchObject({ output: "done", failed: false, limit: undefined });

    // Starting turn 2 triggers max_turns after tool finishes.
    const maxP = runner.run(makeRequest({ config: { maxTurns: 1 } }));
    const maxC = rpc.latest();
    maxC.writeEvent({ type: "agent_start" });
    maxC.writeEvent({ type: "message_end", message: assistantMessage("call read") });
    maxC.writeEvent({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: {} });
    maxC.writeEvent({ type: "tool_execution_end", toolCallId: "read-1", isError: false });
    maxC.writeEvent({ type: "turn_start" });
    maxC.emitClose(1);
    const maxR = await maxP;
    expect(maxR.limit).toEqual({ reason: "max_turns", text: "reached maximum limit of 1 turns (turns: 1)" });
    expect(maxR.output).toBe("call read");

    // timeoutMs kills lingering child after agent_settled without turning it into a timeout failure.
    const settledP = runner.run(makeRequest({ config: { timeoutMs: 500 } }));
    const settledC = rpc.latest();
    settledC.writeEvent({ type: "message_end", message: assistantMessage("done") });
    settledC.writeEvent({ type: "agent_settled" });
    await vi.advanceTimersByTimeAsync(500);
    settledC.emitClose(0);
    await expect(settledP).resolves.toMatchObject({ output: "done", failed: false, limit: undefined });

    // timeoutMs before settlement returns timeout limit.
    const toP = runner.run(makeRequest({ config: { timeoutMs: 400 } }));
    const toC = rpc.latest();
    await vi.advanceTimersByTimeAsync(400);
    toC.emitClose(1);
    const toR = await toP;
    expect(toR.failed).toBe(true);
    expect(toR.limit?.reason).toBe("timeout");
  });

  it("delegates Windows fallback and POSIX repeated SIGKILL escalation to supervisor.terminateTree", async () => {
    // Windows taskkill failure falls back to child.kill("SIGKILL").
    const win = makeHarness({ platform: "win32" });
    win.fakeOs.onExecFile = async () => {
      throw new Error("exit 1");
    };
    const winAbort = new AbortController();
    const winP = win.runner.run(makeRequest({ signal: winAbort.signal }));
    const winC = win.rpc.latest();
    winC.setKillResult(false);
    winAbort.abort();
    await vi.waitFor(() => expect(winC.killCalls).toEqual(["SIGKILL"]));
    winC.emitClose(1);
    const winR = await winP;
    expect(winR.failed).toBe(true);
    expect(winR.progress.run.stderrTail).toContain("kill fallback failed");

    // POSIX group kill keeps re-issuing SIGKILL while group survives after leader exit.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const posix = makeHarness({ platform: "linux" });
    const posixAbort = new AbortController();
    const posixP = posix.runner.run(makeRequest({ signal: posixAbort.signal }));
    const posixC = posix.rpc.latest();
    posix.fakeOs.setGroupProbe(posixC.handle.pid!, "alive");
    posixAbort.abort();
    posixC.setExitCode(0);
    await vi.advanceTimersByTimeAsync(1500);
    const sigkills = () =>
      posix.fakeOs.signals.filter((s) => s.target === "group" && s.pid === posixC.handle.pid && s.sig === "SIGKILL").length;
    expect(sigkills()).toBe(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(sigkills()).toBeGreaterThanOrEqual(2);
    posixC.emitClose(0);
    await expect(posixP).resolves.toMatchObject({ failed: true });
  });

  it("waits for child Background Task cleanup before settling and tolerates denied journal cleanup", async () => {
    const { runner, rpc, supervisor } = makeHarness();
    const bgDir = supervisor.backgroundDir();
    mkdirSync(bgDir, { recursive: true });
    const taskId = "bg_1234567890abcdef";
    const bgJournal = join(bgDir, `${taskId}.journal.json`);
    const bgPid = join(bgDir, `${taskId}.pid`);
    const bgLog = join(bgDir, `${taskId}.log`);

    const p1 = runner.run(makeRequest());
    const c1 = rpc.latest();
    writeFileSync(bgLog, "");
    writeFileSync(bgPid, "2147483645\n");
    writeFileSync(bgJournal, JSON.stringify({
      taskId,
      ownerPid: c1.handle.pid,
      command: "sleep 30",
      outputPath: bgLog,
      pidPath: bgPid,
      startedAt: Date.now(),
      parentSessionId: "child-session",
    }));
    c1.writeEvent({ type: "message_end", message: assistantMessage("done") });
    c1.emitClose(0);
    await expect(p1).resolves.toMatchObject({ failed: false, output: "done" });
    expect(existsSync(bgJournal)).toBe(false);
    expect(existsSync(bgPid)).toBe(false);

    // Even if supervisor.removeSubagentJournal throws, the run still completes cleanly.
    const spy = vi.spyOn(supervisor, "removeSubagentJournal").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    const p2 = runner.run(makeRequest());
    const c2 = rpc.latest();
    c2.writeEvent({ type: "message_end", message: assistantMessage("still done") });
    c2.emitClose(0);
    await expect(p2).resolves.toMatchObject({ failed: false, output: "still done" });
    expect(spy).toHaveBeenCalled();
  });

  it("keeps reports below 40 KB inline, offloads exact 40 KB Unicode reports, and cleans up on write failure", async () => {
    const resultRoot = makeRoot("rpc-result-");
    const { runner, rpc } = makeHarness({ resultRoot });

    // Below threshold stays inline.
    const small = "x".repeat(39_999);
    const pSmall = runner.run(makeRequest());
    const cSmall = rpc.latest();
    cSmall.writeEvent({ type: "message_end", message: assistantMessage(small) });
    cSmall.emitClose(0);
    expect(await pSmall).toMatchObject({ failed: false, output: small });

    // Exact threshold Unicode report written to result file.
    const prefix = "完整结果🚀é";
    const report = prefix + "x".repeat(40_000 - prefix.length);
    const pLarge = runner.run(makeRequest());
    const cLarge = rpc.latest();
    cLarge.writeEvent({ type: "message_end", message: assistantMessage(report) });
    cLarge.emitClose(0);
    const rLarge = await pLarge;
    expect(rLarge.failed).toBe(false);
    const file = deliveredResultPath(rLarge.output);
    expect(isAbsolute(file)).toBe(true);
    expect(resolve(dirname(file), "..")).toBe(resultRoot);
    expect(readFileSync(file, "utf8")).toBe(report);

    // Blocked resultRoot fails cleanly without returning the large report.
    const blockedRoot = join(makeRoot("rpc-blocked-"), "not-a-directory");
    writeFileSync(blockedRoot, "file");
    const blocked = makeHarness({ resultRoot: blockedRoot });
    const pFail = blocked.runner.run(makeRequest());
    const cFail = blocked.rpc.latest();
    cFail.writeEvent({ type: "message_end", message: assistantMessage("x".repeat(40_000)) });
    cFail.emitClose(0);
    const rFail = await pFail;
    expect(rFail.failed).toBe(true);
    expect(rFail.output.length).toBeLessThan(1000);
    expect(rFail.output).toContain("Could not write complete subagent result file");
    expect(rFail.progress.run.status).toBe("failed");
  });
});
