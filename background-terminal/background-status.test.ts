import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import registerBackgroundTerminal from "./background-terminal.js";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";
import { call, createExtensionHarness, extensionCtxFor, removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

const SESSION_ID = "background-status-test-session";

interface Fixture {
  runtime: BackgroundTerminalRuntime;
  harness: ReturnType<typeof createExtensionHarness>;
  ctx: ReturnType<typeof extensionCtxFor>;
  statusTool: ReturnType<ReturnType<typeof createExtensionHarness>["tool"]>;
  storageDir: string;
}

const fixtures: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  const storageDir = mkdtempSync(join(tmpdir(), "bt-status-"));
  const runtime = createBackgroundTerminalRuntime({ storageDir });
  const harness = createExtensionHarness((pi) => registerBackgroundTerminal(pi, { runtime }));
  const ctx = extensionCtxFor(SESSION_ID);
  await harness.handlers.session_start?.({ type: "session_start", reason: "startup" }, ctx);
  const fixture: Fixture = { runtime, harness, ctx, statusTool: harness.tool("background_status"), storageDir };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.harness.handlers.session_shutdown?.({ type: "session_shutdown", reason: "quit" }, fixture.ctx);
    rmSync(fixture.storageDir, { recursive: true, force: true });
  }
});

describe("background_status tool", () => {
  it("requires exactly one task id", async () => {
    const { statusTool } = await createFixture();
    expect(statusTool.parameters.required).toEqual(["id"]);
    expect(Object.keys(statusTool.parameters.properties ?? {})).toEqual(["id"]);
  });

  it("with id, reports status, exit code, output path, line count, tail preview, and the read-tool hint", async () => {
    const { runtime, statusTool } = await createFixture();
    const started = runtime.manager.start(
      'node -e "console.log(\'line-one\'); console.log(\'line-two\')"',
      process.cwd(),
      SESSION_ID,
    );
    await vi.waitFor(() => expect(runtime.manager.get(started.id, SESSION_ID)?.status).toBe("exited"), { timeout: 8000 });

    const text = (await call(statusTool, { id: started.id }, SESSION_ID)).content[0]?.text ?? "";

    expect(text).toContain("status: exited");
    expect(text).toContain("exitCode: 0");
    expect(text).toContain(`Output file: ${started.outputPath}`);
    expect(text).toContain("Lines so far: 2");
    expect(text).toContain("line-one");
    expect(text).toContain("line-two");
    expect(text).toContain("Use the read tool");
  });

  it("reminds on an unchanged running preview, then shows new output normally", async () => {
    const { runtime, statusTool } = await createFixture();
    let write!: (chunk: Buffer) => unknown;
    const task = runtime.manager.start("fixture", process.cwd(), SESSION_ID, {
      operations: { exec: (_command, _cwd, { signal, onData }) => new Promise((_resolve, reject) => {
        write = onData;
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) },
    });
    const preview = async () => (await call(statusTool, { id: task.id }, SESSION_ID)).content[0]!.text;
    write(Buffer.from("initial"));
    expect(await preview()).toContain("initial");
    const repeated = await preview();
    expect(repeated).toContain("end your turn");
    expect(repeated).not.toContain("initial");
    write(Buffer.from(" progress"));
    expect(await preview()).toContain("initial progress");
  });

  it("throws for an unknown task id", async () => {
    const { statusTool } = await createFixture();
    await expect(call(statusTool, { id: "bg_nope" }, SESSION_ID)).rejects.toThrow(
      /No background task found/,
    );
  });
});
