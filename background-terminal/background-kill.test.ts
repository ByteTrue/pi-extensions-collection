import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import registerBackgroundTerminal from "./background-terminal.js";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";
import { call, createExtensionHarness, extensionCtxFor, removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

const SESSION_ID = "background-kill-test-session";
const OTHER_SESSION = "background-kill-other-session";

interface Fixture {
  runtime: BackgroundTerminalRuntime;
  harness: ReturnType<typeof createExtensionHarness>;
  ctx: ReturnType<typeof extensionCtxFor>;
  killTool: ReturnType<ReturnType<typeof createExtensionHarness>["tool"]>;
  storageDir: string;
}

const fixtures: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  const storageDir = mkdtempSync(join(tmpdir(), "bt-kill-"));
  const runtime = createBackgroundTerminalRuntime({ storageDir });
  const harness = createExtensionHarness((pi) => registerBackgroundTerminal(pi, { runtime }));
  const ctx = extensionCtxFor(SESSION_ID);
  await harness.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
  const fixture: Fixture = { runtime, harness, ctx, killTool: harness.tool("background_kill"), storageDir };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.harness.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, fixture.ctx);
    await fixture.runtime.manager.clearSession(OTHER_SESSION);
    rmSync(fixture.storageDir, { recursive: true, force: true });
  }
});

describe("background_kill tool", () => {
  it("stops a running background task", async () => {
    const { runtime, killTool } = await createFixture();
    const started = runtime.manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), SESSION_ID);

    const result = await call(killTool, { id: started.id }, SESSION_ID);

    expect(result.content[0]?.text).toContain("Stopped");
    expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("killed");
  });

  it("rejects an unconfirmed stop instead of reporting success", async () => {
    const { runtime, killTool } = await createFixture();
    let finish!: (error: Error) => void;
    const completion = new Promise<{ exitCode: number }>((_resolve, reject) => { finish = reject; });
    const exec = vi.fn(() => completion);
    const started = runtime.manager.start("stalled command", process.cwd(), SESSION_ID, { operations: { exec } });
    await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce(), { timeout: 8000 });
    vi.useFakeTimers();
    try {
      const onSuccess = vi.fn();
      const onError = vi.fn();
      void call(killTool, { id: started.id }, SESSION_ID).then(onSuccess, onError);
      await vi.advanceTimersByTimeAsync(5000);
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(new Error("Background command termination could not be confirmed."));
      expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("running");
    } finally {
      vi.useRealTimers();
      finish(new Error("aborted"));
    }
  });

  it("sends a completion notice when a task is stopped", async () => {
    const { runtime, harness, killTool } = await createFixture();
    const started = runtime.manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), SESSION_ID);

    const result = await call(killTool, { id: started.id }, SESSION_ID);
    expect(result.content[0]?.text).toContain("Stopped");

    await vi.waitFor(() => expect(harness.sent).toHaveLength(1), { timeout: 8000 });
    expect(harness.sent[0]?.message.content).toContain(started.id);
    expect(harness.sent[0]?.message.content).toContain('state="killed"');
    expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("killed");
  });

  it("reports an already-finished task without erroring", async () => {
    const { runtime, killTool } = await createFixture();
    const started = runtime.manager.start('node -e ""', process.cwd(), SESSION_ID);
    await vi.waitFor(() => expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("exited"), { timeout: 8000 });

    const result = await call(killTool, { id: started.id }, SESSION_ID);

    expect(result.content[0]?.text).toContain("already exited");
  });

  it("cannot stop another session's task", async () => {
    const { runtime, killTool } = await createFixture();
    const started = runtime.manager.start('node -e "setInterval(() => {}, 1000)"', process.cwd(), OTHER_SESSION);

    await expect(call(killTool, { id: started.id }, SESSION_ID)).rejects.toThrow(
      /No background task found/,
    );
    expect(runtime.manager.get(started.id, OTHER_SESSION)?.status).toBe("running");
  });

  it("throws for an unknown task id", async () => {
    const { killTool } = await createFixture();
    await expect(call(killTool, { id: "bg_nope" }, SESSION_ID)).rejects.toThrow(
      /No background task found/,
    );
  });
});
