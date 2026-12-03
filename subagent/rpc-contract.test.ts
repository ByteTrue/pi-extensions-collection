import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

type RpcResponse = {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: { disposition?: string };
};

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
    let stderr = "";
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
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });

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
      expect(stderr).toBe("");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
