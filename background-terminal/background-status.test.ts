import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { manager, registerBackgroundStatusTool } from "./background-terminal.js";
import { call, registerOne, removeIsolatedTmpdir } from "./test-helpers.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

const SESSION_ID = "background-status-test-session";

describe("background_status tool", () => {
  afterEach(async () => {
    await manager.clearSession(SESSION_ID);
  });

  it("requires exactly one task id", () => {
    const { parameters } = registerOne(registerBackgroundStatusTool);
    expect(parameters.required).toEqual(["id"]);
    expect(Object.keys(parameters.properties ?? {})).toEqual(["id"]);
  });

  it("with id, reports status, exit code, output path, line count, tail preview, and the read-tool hint", async () => {
    manager.init(() => {});
    const started = manager.start(
      'node -e "console.log(\'line-one\'); console.log(\'line-two\')"',
      process.cwd(),
      SESSION_ID,
    );
    await vi.waitFor(() => expect(manager.get(started.id, SESSION_ID)?.status).toBe("exited"), { timeout: 8000 });

    const text = (await call(registerOne(registerBackgroundStatusTool), { id: started.id }, SESSION_ID)).content[0]?.text ?? "";

    expect(text).toContain("status: exited");
    expect(text).toContain("exitCode: 0");
    expect(text).toContain(`Output file: ${started.outputPath}`);
    expect(text).toContain("Lines so far: 2");
    expect(text).toContain("line-one");
    expect(text).toContain("line-two");
    expect(text).toContain("Use the read tool");
  });

  it("reminds on an unchanged running preview, then shows new output normally", async () => {
    const tool = registerOne(registerBackgroundStatusTool);
    let write!: (chunk: Buffer) => unknown;
    const task = manager.start("fixture", process.cwd(), SESSION_ID, {
      operations: { exec: (_command, _cwd, { signal, onData }) => new Promise((_resolve, reject) => {
        write = onData;
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }) },
    });
    const preview = async () => (await call(tool, { id: task.id }, SESSION_ID)).content[0]!.text;
    write(Buffer.from("initial"));
    expect(await preview()).toContain("initial");
    const repeated = await preview();
    expect(repeated).toContain("end your turn");
    expect(repeated).not.toContain("initial");
    write(Buffer.from(" progress"));
    expect(await preview()).toContain("initial progress");
  });

  it("throws for an unknown task id", async () => {
    await expect(call(registerOne(registerBackgroundStatusTool), { id: "bg_nope" }, SESSION_ID)).rejects.toThrow(
      /No background task found/,
    );
  });
});
