import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createProcessSupervisor } from "../shared/process-supervision.js";
import { createRpcRunner, type SubagentRunControl } from "./rpc-runner.js";
import { writeFakePiScript } from "./test-helpers/fake-pi.js";

type RpcResponse = {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: { disposition?: string };
};

const RETRYABLE_RM_CODES = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);

/**
 * Removes a temporary child-process directory, yielding between retries so
 * Windows can finish releasing the exited process's cwd handle or AV locks.
 */
async function removeTempDir(dir: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 50;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RM_CODES.has(code) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 250);
    }
  }
}

describe("installed Pi RPC contract", () => {
  it("correlates command ids and accepts native steer without calling a model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-real-rpc-"));
    const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const cli = join(dirname(packageEntry), "bundle", "cli.js");
    const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--no-tools", "--no-extensions"], {
      cwd: dir,
      env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, "agent") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const responses: RpcResponse[] = [];
    let buffer = "";
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line) as RpcResponse;
        if (event.type === "response") responses.push(event);
      }
    });
    // Pi may warn that no models are configured; this protocol probe must not require credentials.
    child.stderr.resume();

    try {
      child.stdin.write(`${JSON.stringify({ id: "state", type: "get_state" })}\n`);
      child.stdin.write(`${JSON.stringify({ id: "steer", type: "steer", message: "idle contract probe" })}\n`);
      await vi.waitFor(() => expect(responses).toHaveLength(2), { timeout: 10_000, interval: 10 });

      expect(responses[0]).toMatchObject({ id: "state", type: "response", command: "get_state", success: true });
      expect(responses[1]).toMatchObject({
        id: "steer",
        type: "response",
        command: "steer",
        success: true,
        data: { disposition: "queued" },
      });
      child.stdin.end();
      await expect(exited).resolves.toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      await removeTempDir(dir);
    }
  }, 20_000);
});

describe("real child stdio RPC runner contract (ADR 0001)", () => {
  it("correlates prompt/steer, delivers a marked user message, dismisses UI requests, and closes stdin on agent_settled", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "subagent-stdio-contract-")));
    const logPath = join(dir, "events.json");
    const fake = writeFakePiScript(dir, [
      `const logPath = ${JSON.stringify(logPath)};`,
      'const seen = { commands: [], uiResponses: [], envGuard: process.env.PI_SUBAGENT_CHILD, stdinEnded: false };',
      'const save = () => fs.writeFileSync(logPath, JSON.stringify(seen));',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk.toString("utf8");',
      '  let nl;',
      '  while ((nl = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, nl);',
      '    buf = buf.slice(nl + 1);',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.type === "extension_ui_response") { seen.uiResponses.push(msg); save(); continue; }',
      '    seen.commands.push(msg); save();',
      '    if (msg.type === "prompt") {',
      '      emit({ type: "response", id: msg.id, command: "prompt", success: true, data: { disposition: "started" } });',
      '      emit({ type: "agent_start" });',
      '      emit({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Proceed?" });',
      '    } else if (msg.type === "steer") {',
      '      process.stdout.write([',
      '        { type: "message_end", message: { role: "user", content: [{ type: "text", text: msg.message }] } },',
      '        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "steered result" }], stopReason: "stop" } },',
      '        { type: "agent_settled" },',
      '        { type: "response", id: msg.id, command: "steer", success: true, data: { disposition: "queued" } },',
      '      ].map((event) => JSON.stringify(event)).join("\\n") + "\\n");',
      '    }',
      '  }',
      '});',
      'process.stdin.on("end", () => { seen.stdinEnded = true; save(); process.exit(0); });',
    ]);
    const supervisor = createProcessSupervisor({ stateRoot: dir });
    const runner = createRpcRunner({
      supervisor,
      resultRoot: dir,
      resolveCli: () => ({ command: process.execPath, args: [fake] }),
      activeChildren: new Map(),
    });
    const controller = new AbortController();
    let runPromise: Promise<unknown> | undefined;
    try {
      let control!: SubagentRunControl;
      const pendingRun = runner.run({
        cwd: dir,
        prompt: "start",
        config: { sessionId: "sub_contract01", env: { PI_SUBAGENT_CHILD: "0" } },
        runId: "contract",
        agent: "explore",
        promptSummary: "start",
        sessionId: "sub_contract01",
        signal: controller.signal,
        onControl: (c) => { control = c; },
      });
      runPromise = pendingRun;
      await vi.waitFor(() => {
        const raw = readFileSync(logPath, "utf8");
        expect(JSON.parse(raw).uiResponses).toHaveLength(1);
      }, { timeout: 5_000, interval: 20 });

      const disposition = await control.steer("focus on stdio");
      expect(disposition).toBe("delivered");
      const result = await pendingRun;
      expect(result).toMatchObject({ output: "steered result", failed: false });
      const recorded = JSON.parse(readFileSync(logPath, "utf8")) as {
        commands: Array<{ type: string; message?: string }>;
        uiResponses: Array<{ type: string; id: string; cancelled: boolean }>;
        envGuard: string;
        stdinEnded: boolean;
      };
      expect(recorded.envGuard).toBe("1");
      expect(recorded.uiResponses).toEqual([{ type: "extension_ui_response", id: "ui-1", cancelled: true }]);
      expect(recorded.commands.map((c) => c.type)).toEqual(["prompt", "steer"]);
      expect(recorded.commands[1]?.message).toMatch(/^\[subagent-steer:steer-\d+\]\nfocus on stdio$/);
      expect(recorded.stdinEnded).toBe(true);
    } finally {
      controller.abort();
      await runPromise?.catch(() => undefined);
      await removeTempDir(dir);
    }
  }, 20_000);
});
