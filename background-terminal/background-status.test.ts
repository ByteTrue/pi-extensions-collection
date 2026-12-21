import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import registerBackgroundTerminal from "./background-terminal.js";
import { createBackgroundTerminalRuntime, type BackgroundTerminalRuntime } from "./runtime.js";
import { call, createExtensionHarness, extensionCtxFor } from "./test-helpers.js";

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

  it("teaches that waiting is a text-only reply in its snippet and description", async () => {
    const { statusTool } = await createFixture();
    expect(String(statusTool.promptSnippet)).toContain("End your turn to wait; do not poll.");
    expect(String(statusTool.description)).toContain("reply with text and no tool call");
  });

  it("reminds on every running preview, including before output and unchanged repeats", async () => {
    const { runtime, statusTool } = await createFixture();
    let write!: (chunk: Buffer) => unknown;
    const task = runtime.manager.start("fixture", process.cwd(), SESSION_ID, {
      operations: { exec: (_command, _cwd, { signal, onData }) => new Promise((_resolve, reject) => {
        write = onData;
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) },
    });
    const reminder = "Reply with text and no tool call to end your turn and wait; the exit notice arrives automatically.";
    const preview = async () => (await call(statusTool, { id: task.id }, SESSION_ID)).content[0]!.text;
    const silent = await preview();
    expect(silent).toContain("(no output yet, still running)");
    expect(silent).toContain(reminder);
    write(Buffer.from("initial"));
    const first = await preview();
    expect(first).toContain("initial");
    expect(first).toContain(reminder);
    const repeated = await preview();
    expect(repeated).toContain("Preview unchanged.");
    expect(repeated).toContain(reminder);
    expect(repeated).not.toContain("initial");
    write(Buffer.from(" progress"));
    const updated = await preview();
    expect(updated).toContain("initial progress");
    expect(updated).toContain(reminder);
  });

  it("scopes tool lookups by the session file shape the host reports", async () => {
    const { runtime, statusTool } = await createFixture();
    const task = runtime.manager.start("fixture", process.cwd(), SESSION_ID, {
      parentSessionFile: "owner.jsonl",
      operations: { exec: () => new Promise(() => {}) },
    });
    const owned = await call(statusTool, { id: task.id }, SESSION_ID, { sessionFile: "owner.jsonl" });
    expect(owned.content[0]?.text).toContain(`[${task.id}] fixture`);
    await expect(call(statusTool, { id: task.id }, SESSION_ID, { sessionFile: "copy.jsonl" })).rejects.toThrow(
      /No background task found/,
    );
  });

  it("throws for an unknown task id", async () => {
    const { statusTool } = await createFixture();
    await expect(call(statusTool, { id: "bg_nope" }, SESSION_ID)).rejects.toThrow(
      /No background task found/,
    );
  });
});
