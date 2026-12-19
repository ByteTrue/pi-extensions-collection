import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { writeFakePiScript } from "./test-helpers/fake-pi.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));

import { rpcRunner } from "./rpc-runner.js";
import {
  normalizeTask,
  SubagentTaskManager,
  type SubagentInput,
  type SubagentTaskRecord,
} from "./subagent.js";

const agentDir = mkdtempSync(join(tmpdir(), "subagent-byte6-"));
beforeAll(() => vi.stubEnv("PI_CODING_AGENT_DIR", agentDir));
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
  removeIsolatedTmpdir();
});

// The fake pi CLI logs its argv and exits with a chosen code after a delay, so
// a real child process exercises the abort-vs-close race (BYTE-6 #17).
function makeFakePi(dir: string, exitCode: number, delayMs: number): string {
  const log = join(dir, "fake-pi-log.json");
  writeFakePiScript(dir, [
    'const log = ' + JSON.stringify(log) + ';',
    'const args = process.argv.slice(2);',
    "fs.existsSync(log) || fs.writeFileSync(log, '[]');",
    "const entries = JSON.parse(fs.readFileSync(log, 'utf8'));",
    'entries.push({ args, pid: process.pid });',
    'fs.writeFileSync(log, JSON.stringify(entries));',
    'setTimeout(() => process.exit(' + exitCode + '), ' + delayMs + ');',
  ]);
  return log;
}

describe("stop vs close race (BYTE-6 #17)", () => {
  it("a stopped task reads as cancelled, not as the child stderr, whichever way the child exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-stop-"));
    const prevCliJs = process.env.PI_CLI_JS;
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      // Child ignores nothing, just runs long; the stop kill lands mid-run and
      // the process exits non-zero (taskkill /F → 1, SIGTERM default → 143).
      const log = makeFakePi(dir, 3, 60_000);
      process.env.PI_CLI_JS = join(dir, "fake-pi.cjs");

      const controller = new AbortController();
      const run = rpcRunner.run({
        cwd: dir,
        prompt: "long work",
        config: { sessionId: "sub_stop_race" },
        runId: "explore",
        agent: "explore",
        promptSummary: "long work",
        sessionId: "sub_stop_race",
        signal: controller.signal,
      });
      // Give the child time to start, then stop it.
      await new Promise((resolve) => setTimeout(resolve, 900));
      controller.abort();
      const result = await run;

      const entries = JSON.parse(readFileSync(log, "utf8")) as Array<{ args: string[] }>;
      expect(entries.length).toBe(1);
      // Whatever the exit code was, the run must read as cancelled rather than as a plain failure
      // carrying the child's dying stderr. The task's own status is decided by the stop path; this
      // flag only says the run did not finish on its own, which is what it does here.
      expect(result.output).toMatch(/cancelled/i);
      expect(result.failed).toBe(true);
    } finally {
      if (prevCliJs === undefined) delete process.env.PI_CLI_JS;
      else process.env.PI_CLI_JS = prevCliJs;
      if (prevChild !== undefined) process.env.PI_SUBAGENT_CHILD = prevChild;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("manager-level stop is not overwritten by a later complete", () => {
    const mgr = new SubagentTaskManager();
    mgr.init(() => {}, () => {});
    const controller = new AbortController();
    mgr.register({
      id: "s1",
      parentSessionId: "s",
      description: "d",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller,
      notifyOnExit: false,
    });
    expect(mgr.stop("s1")).toBe(true);
    expect(mgr.get("s1")?.status).toBe("cancelled");
    // The run then settles through complete() with the cancelled flag; the
    // record must stay cancelled regardless of the failed flag it carries.
    mgr.complete("s1", "child exited with code 3", true, true);
    expect(mgr.get("s1")?.status).toBe("cancelled");
  });
});

describe("session_shutdown reload keeps notifications (BYTE-6 #17)", () => {
  it("flushes pending exit notifications and stops the ticker on /reload", async () => {
    const sent: Array<{ customType?: string }> = [];
    const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
    const mod = await import("./subagent.js");
    const subagentExtension = mod.default;
    const subagentManager = mod.subagentManager;
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_SUBAGENT_CHILD;
    try {
      subagentExtension({
        sendMessage: (msg: { customType?: string }) => {
          sent.push(msg);
        },
        on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
          handlers.set(event, handler);
        },
      } as Parameters<typeof subagentExtension>[0]);
    } finally {
      if (prevChild !== undefined) process.env.PI_SUBAGENT_CHILD = prevChild;
    }
    handlers.get("session_start")?.({}, { sessionManager: { getSessionId: () => "s-reload" } });
    handlers.get("agent_start")?.();

    const record: import("./subagent.js").SubagentTaskRecord = {
      id: "sub_reload_1",
      parentSessionId: "s-reload",
      description: "d",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller: new AbortController(),
      notifyOnExit: true,
      done: Promise.resolve(),
    };
    subagentManager.register(record);
    // Completing while the agent is busy parks the notification in pendingExits.
    subagentManager.complete("sub_reload_1", "done work", false);
    expect(sent).toHaveLength(0);

    // /reload used to return early here, losing the notification.
    await handlers.get("session_shutdown")?.({ reason: "reload" });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.customType).toBe("subagent-notify");
  });
});

describe("session shutdown reporting", () => {
  it("emits a cancelled terminal snapshot before deleting running records", async () => {
    const manager = new SubagentTaskManager();
    const changes: Array<SubagentTaskRecord | undefined> = [];
    manager.init(() => {}, (task) => changes.push(task));
    manager.register({
      id: "shutdown-task",
      parentSessionId: "shutdown-session",
      description: "running",
      status: "running",
      output: "",
      startedAt: Date.now(),
      controller: new AbortController(),
      notifyOnExit: false,
      done: Promise.resolve(),
    });

    await manager.clearSession("shutdown-session");

    expect(changes.some((task) => task?.id === "shutdown-task" && task.status === "cancelled")).toBe(true);
    expect(manager.get("shutdown-task")).toBeUndefined();
  });
});

describe("continuation session validation (BYTE-6 #18)", () => {
  it("rejects a model-supplied resume argument: continuing is a Continuation Message", () => {
    const modelInput = { task: "x", agent: "explore", description: "x", resume: "sub_abc12345" } as unknown as SubagentInput;
    expect(() => normalizeTask(modelInput)).toThrow(
      /"resume" is not a parameter.*subagent_steer/,
    );
  });

  it("rejects continuation sessions that are not session-id shaped", () => {
    expect(() => normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "bad id with spaces" })).toThrow(/continueSession/i);
    expect(() => normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "a".repeat(200) })).toThrow(/continueSession/i);
    expect(() => normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "../../etc/passwd" })).toThrow(/continueSession/i);
  });

  it("rejects id values that are not session-id shaped", () => {
    expect(() => normalizeTask({ task: "x", agent: "explore", description: "x", id: "bad id" })).toThrow(/\bid\b/i);
    expect(() => normalizeTask({ task: "x", agent: "explore", description: "x", id: "x".repeat(200) })).toThrow(/\bid\b/i);
  });

  it("keeps accepting well-formed ids and continuation sessions", () => {
    expect(
      normalizeTask({ task: "x", agent: "explore", description: "x", id: "abc12345-6789-4abc-9def-0123456789ab" }).id,
    ).toBe("abc12345-6789-4abc-9def-0123456789ab");
    expect(normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "sub_abc12345" }).continueSession).toBe(
      "sub_abc12345",
    );
    // D11: only sessions this extension created may be continued.
    expect(() =>
      normalizeTask({ task: "x", agent: "explore", description: "x", continueSession: "abc12345" }),
    ).toThrow(/only subagent sessions/);
  });

  it("never forwards a malformed resume into pi argv", async () => {
    await expect(
      rpcRunner.run({
        cwd: agentDir,
        prompt: "test",
        config: { resumeSession: "bad;rm -rf /" },
        runId: "explore",
        agent: "explore",
        promptSummary: "test",
        sessionId: "sub_bad",
      }),
    ).rejects.toThrow(/resume session/i);
  });
});
