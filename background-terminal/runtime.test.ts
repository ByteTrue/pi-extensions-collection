import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackgroundWorkRegistry } from "../shared/background-work.js";
import { createBackgroundTerminalRuntime, prependAgentBinToPath } from "./runtime.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bt-runtime-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("prependAgentBinToPath", () => {
  it("prepends bin dir when absent without mutating the source env", () => {
    const base: NodeJS.ProcessEnv = { PATH: `/usr/bin${delimiter}/bin`, KEEP: "1" };
    const result = prependAgentBinToPath(base, "/agent/bin");
    expect(result.PATH).toBe(`/agent/bin${delimiter}/usr/bin${delimiter}/bin`);
    expect(result.KEEP).toBe("1");
    expect(base.PATH).toBe(`/usr/bin${delimiter}/bin`);
  });

  it("handles empty or missing PATH and deduplicates an existing entry", () => {
    expect(prependAgentBinToPath({}, "/agent/bin").PATH).toBe("/agent/bin");
    expect(prependAgentBinToPath({ PATH: "" }, "/agent/bin").PATH).toBe("/agent/bin");
    expect(
      prependAgentBinToPath({ PATH: `/usr/bin${delimiter}/agent/bin` }, "/agent/bin").PATH,
    ).toBe(`/usr/bin${delimiter}/agent/bin`);
    // Substring match alone does not count as already present.
    expect(prependAgentBinToPath({ PATH: "/agent/bin2" }, "/agent/bin").PATH).toBe(
      `/agent/bin${delimiter}/agent/bin2`,
    );
  });

  it("preserves a case-insensitive Windows Path key instead of adding a duplicate PATH key", () => {
    const result = prependAgentBinToPath({ Path: "C:\\Windows\\System32" }, "C:\\agent\\bin");
    expect(result.Path).toBe(`C:\\agent\\bin${delimiter}C:\\Windows\\System32`);
    expect("PATH" in result).toBe(false);
  });
});

describe("createBackgroundTerminalRuntime", () => {
  it("isolates storage, task maps, callbacks, and work registry across runtimes", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const workA = createBackgroundWorkRegistry();
    const workB = createBackgroundWorkRegistry();
    const exitsA: string[] = [];
    const exitsB: string[] = [];

    const runtimeA = createBackgroundTerminalRuntime({
      storageDir: dirA,
      workRegistry: workA,
      callbacks: { onExit: (task) => exitsA.push(task.id) },
      operations: {
        exec: async (_cmd, _cwd, { onData }) => {
          onData(Buffer.from("from-a\n"));
          return { exitCode: 0 };
        },
      },
    });
    let finishB!: (result: { exitCode: number }) => void;
    const runtimeB = createBackgroundTerminalRuntime({
      storageDir: dirB,
      workRegistry: workB,
      callbacks: { onExit: (task) => exitsB.push(task.id) },
      operations: {
        exec: () =>
          new Promise((resolve) => {
            finishB = resolve;
          }),
      },
    });

    const taskA = runtimeA.manager.start("cmd-a", process.cwd(), "sess");
    const taskB = runtimeB.manager.start("cmd-b", process.cwd(), "sess");

    expect(taskA.outputPath).toBe(join(dirA, `${taskA.id}.log`));
    expect(taskB.outputPath).toBe(join(dirB, `${taskB.id}.log`));
    expect(runtimeA.manager.get(taskB.id, "sess")).toBeNull();
    expect(runtimeB.manager.get(taskA.id, "sess")).toBeNull();
    expect(workA.running("sess").map((item) => item.id)).not.toContain(taskB.id);
    expect(workB.running("sess").map((item) => item.id)).toEqual([taskB.id]);

    await vi.waitFor(() => expect(exitsA).toEqual([taskA.id]));
    expect(exitsB).toEqual([]);
    expect(readFileSync(taskA.outputPath, "utf8")).toBe("from-a\n");

    finishB({ exitCode: 0 });
    await vi.waitFor(() => expect(exitsB).toEqual([taskB.id]));
    expect(workB.running("sess")).toEqual([]);
  });

  it("scopes task access and Background Work to the parent session file", async () => {
    const dir = makeTempDir();
    const work = createBackgroundWorkRegistry();
    const runtime = createBackgroundTerminalRuntime({
      storageDir: dir,
      workRegistry: work,
      operations: {
        exec: (_cmd, _cwd, { signal }) =>
          new Promise((resolve) => {
            signal?.addEventListener("abort", () => resolve({ exitCode: null }), { once: true });
          }),
      },
    });
    const owned = runtime.manager.start("echo private", process.cwd(), "same-id", {
      parentSessionFile: "owner.jsonl",
    });

    expect(readFileSync(join(dir, `${owned.id}.journal.json`), "utf8")).toContain('"parentSessionFile":"owner.jsonl"');
    expect(runtime.manager.get(owned.id, "same-id", "copy.jsonl")).toBeNull();
    expect(runtime.manager.list("same-id", "copy.jsonl")).toEqual([]);
    expect(runtime.manager.kill(owned.id, "same-id", "copy.jsonl")).toBe(false);
    expect(work.running("same-id", "copy.jsonl")).toEqual([]);
    expect(work.running("same-id", "owner.jsonl")).toMatchObject([{ id: owned.id, kind: "shell" }]);

    await runtime.manager.clearSession("same-id", false, "owner.jsonl");
  });

  it("sweeps and reaps only within its injected storageDir", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const oldDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const oldLogA = join(dirA, "bg_00000000000000a1.log");
    const oldLogB = join(dirB, "bg_00000000000000b1.log");
    writeFileSync(oldLogA, "a");
    writeFileSync(oldLogB, "b");
    utimesSync(oldLogA, oldDate, oldDate);
    utimesSync(oldLogB, oldDate, oldDate);

    const id = "bg_00000000000000a2";
    const orphanLog = join(dirA, `${id}.log`);
    const orphanPid = join(dirA, `${id}.pid`);
    const orphanJournal = join(dirA, `${id}.journal.json`);
    writeFileSync(orphanLog, "orphan output\n");
    writeFileSync(orphanPid, "");
    writeFileSync(
      orphanJournal,
      JSON.stringify({
        taskId: id,
        ownerPid: 999_999,
        command: "echo orphan",
        outputPath: orphanLog,
        pidPath: orphanPid,
        startedAt: Date.now() - 60_000,
        parentSessionId: "sess-orphan",
        cwd: process.cwd(),
      }),
    );

    const runtimeA = createBackgroundTerminalRuntime({ storageDir: dirA });
    const seen: string[] = [];
    await runtimeA.reapOrphans((task) => {
      seen.push(task.id);
      return true;
    });
    runtimeA.sweepOrphanLogs();

    expect(seen).toEqual([id]);
    expect(existsSync(orphanJournal)).toBe(false);
    expect(existsSync(orphanLog)).toBe(true);
    expect(existsSync(oldLogA)).toBe(false);
    expect(existsSync(oldLogB)).toBe(true);
  });
});
