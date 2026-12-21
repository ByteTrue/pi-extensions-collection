import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import registerBackgroundTerminal from "./background-terminal.js";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";
import {
  call,
  createExtensionHarness,
  extensionCtxFor,
} from "./test-helpers.js";

const SESSION = "background-run-session";

interface Fixture {
  runtime: BackgroundTerminalRuntime;
  harness: ReturnType<typeof createExtensionHarness>;
  ctx: ReturnType<typeof extensionCtxFor>;
  runTool: ReturnType<ReturnType<typeof createExtensionHarness>["tool"]>;
  storageDir: string;
}

const fixtures: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  const storageDir = mkdtempSync(join(tmpdir(), "bt-run-"));
  const runtime = createBackgroundTerminalRuntime({ storageDir });
  const harness = createExtensionHarness((pi) => registerBackgroundTerminal(pi, { runtime }));
  const ctx = extensionCtxFor(SESSION);
  await harness.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
  const fixture: Fixture = { runtime, harness, ctx, runTool: harness.tool("background_run"), storageDir };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const fixture of fixtures.splice(0)) {
    await fixture.harness.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, fixture.ctx);
    rmSync(fixture.storageDir, { recursive: true, force: true });
  }
});

describe("background_run tool", () => {
  it("defines its own schema: command only, refusing unknown parameters including timeout", async () => {
    const { runTool } = await createFixture();
    expect(runTool.name).toBe("background_run");
    expect(Object.keys(runTool.parameters.properties ?? {})).toEqual(["command"]);
    expect(runTool.parameters.required).toEqual(["command"]);
    expect(runTool.parameters.additionalProperties).toBe(false);

    await expect(call(runTool, { command: "echo x", timeout: 60 }, SESSION)).rejects.toThrow(
      /"timeout" is not a parameter of background_run.*background_kill.*timeout/i,
    );
    await expect(call(runTool, { command: "echo x", cwd: "/tmp" }, SESSION)).rejects.toThrow(
      /Unknown parameter: cwd\. Valid parameters: command\./,
    );

    const description = String(runTool.description);
    const guidelines = (runTool.promptGuidelines ?? []).join("\n");
    expect(description).not.toMatch(/\btimeout\b|timed-out/i);
    expect(guidelines).not.toMatch(/\btimeout\b|renew a long-running/i);
    expect(guidelines).toContain("reply with text and no tool call — that ends the turn");
    expect(guidelines).toContain("Text alongside a background_status call does not end the turn");
    expect(guidelines).toContain("Ending the turn does not end the task; the exit notice wakes you in a new turn");
  });

  it("returns a task id immediately and never blocks, even for a long command", { timeout: 10_000 }, async () => {
    const { runTool, runtime } = await createFixture();
    const startedAt = Date.now();
    const result = await call(runTool, { command: "sleep 30" }, SESSION);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    const text = result.content[0]?.text ?? "";
    expect(text).toMatch(/Started in background: bg_[0-9a-f]+/);
    expect(text).toContain("status: running");
    expect(text).toContain("No lifetime cap");
    expect(text).toContain("Do not poll or sleep on it");

    const id = text.match(/bg_[0-9a-f]+/)?.[0];
    expect(runtime.manager.get(id!, SESSION)?.status).toBe("running");
  });

  it("fires the exit notification exactly once when the command finishes", { timeout: 10_000 }, async () => {
    const { runTool, harness } = await createFixture();
    const result = await call(runTool, { command: "sleep 0.5; echo done" }, SESSION);
    const id = result.content[0]?.text.match(/(bg_[0-9a-f]+)/)?.[1]!;
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1), { timeout: 8000 });
    expect(harness.sent[0]?.message.content).toContain(id);
    expect(harness.sent[0]?.message.content).toContain("done");
  });

  it("has no lifetime cap and runs until the command exits or the session ends", async () => {
    const { runTool, runtime } = await createFixture();
    const result = await call(runTool, { command: "echo x" }, SESSION);
    const id = result.content[0]?.text.match(/(bg_[0-9a-f]+)/)?.[1];
    await vi.waitFor(() => expect(runtime.manager.get(id!, SESSION)?.status).not.toBe("running"), { timeout: 5000 });
    expect(runtime.manager.get(id!, SESSION)).not.toHaveProperty("timeoutSeconds");
    expect(result.content[0]?.text).toContain("No lifetime cap; it runs until it exits, background_kill stops it, or the session ends.");
  });

  it("passes the session ID to the command", async () => {
    const { runTool, runtime } = await createFixture();
    const result = await call(runTool, { command: "echo $PI_SESSION_ID" }, SESSION);
    const id = result.content[0]?.text.match(/(bg_[0-9a-f]+)/)?.[1];
    await vi.waitFor(() => expect(runtime.manager.get(id!, SESSION)?.status).not.toBe("running"), { timeout: 5000 });
    expect(runtime.manager.get(id!, SESSION)?.tail.trim()).toBe(SESSION);
  });

  it.each([undefined, "~/pi-background-agent-test", ""])("prepends the resolved agent bin dir with PI_CODING_AGENT_DIR=%s", async (agentDir) => {
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const bin = join(getAgentDir(), "bin");
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    vi.stubEnv(pathKey, (process.env[pathKey] ?? "").split(delimiter).filter((entry) => entry !== bin).join(delimiter));
    const { runTool, runtime } = await createFixture();
    const result = await call(runTool, {
      command: 'node -e "console.log(JSON.stringify(process.env.PATH.split(require(\'path\').delimiter)))"',
    }, SESSION);
    const id = result.content[0]?.text.match(/(bg_[0-9a-f]+)/)?.[1]!;
    await vi.waitFor(() => expect(runtime.manager.get(id, SESSION)?.status).not.toBe("running"), { timeout: 8000 });
    const outputPath = runtime.manager.get(id, SESSION)!.outputPath;
    expect(JSON.parse(readFileSync(outputPath, "utf8").trim())).toContain(bin);
  });

  it("publishes running shells to the runtime background-work registry", async () => {
    const { runTool, runtime, harness, ctx } = await createFixture();
    const result = await call(runTool, { command: "sleep 30" }, SESSION);
    const id = result.content[0]?.text.match(/(bg_[0-9a-f]+)/)?.[1];
    expect(
      runtime.workRegistry.running(SESSION).some((work) => work.kind === "shell" && work.id === id),
    ).toBe(true);

    await harness.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, ctx);
    expect(runtime.workRegistry.running(SESSION).some((work) => work.id === id)).toBe(false);
  });
});
