import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { BackgroundManager, OUTPUT_FILE_CAP_BYTES, type BackgroundTask } from "./runtime.js";
import { removeIsolatedTmpdir } from "./test-helpers.js";

// Retained only for the three dynamic-import /reload legacy-key compatibility tests below.
vi.mock("node:os", async (importOriginal) => (await import("./test-helpers.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

// Passes through to the real implementation; only makes createWriteStream observable so the
// output-stream error listener can be exercised. Transparent to every other test here.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: vi.fn((...args: Parameters<typeof actual.createWriteStream>) => actual.createWriteStream(...args)),
    writeFileSync: vi.fn((...args: Parameters<typeof actual.writeFileSync>) => actual.writeFileSync(...args)),
    rmSync: vi.fn((...args: Parameters<typeof actual.rmSync>) => actual.rmSync(...args)),
  };
});
import * as fs from "node:fs";

const SESSION_A = "session-a";
const SESSION_B = "session-b";
const FOREVER = 'node -e "setInterval(() => {}, 1000)"';

describe("BackgroundManager", () => {
  const managers: Array<{ manager: BackgroundManager; dir: string }> = [];

  afterEach(async () => {
    for (const { manager, dir } of managers.splice(0)) {
      await manager.clearSession(SESSION_A);
      await manager.clearSession(SESSION_B);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createManagerWithDir(): { manager: BackgroundManager; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "bt-manager-"));
    const manager = new BackgroundManager({ storageDir: dir });
    manager.init(() => {});
    managers.push({ manager, dir });
    return { manager, dir };
  }

  function createManager(): BackgroundManager {
    return createManagerWithDir().manager;
  }

  it("runs a command in the background, streams output to a real file, and resolves exit status", async () => {
    const manager = createManager();
    const exits: Array<{ id: string; status: string }> = [];
    manager.init((task) => exits.push({ id: task.id, status: task.status }));

    const started = manager.start('node -e "console.log(\'hello from background\')"', process.cwd(), SESSION_A);
    expect(started.status).toBe("running");
    expect(started.exitCode).toBeNull();

    // Wait for the exit callback itself, not just the status: onExit fires after the output
    // stream closes, which lags the status flip on slow runners.
    await vi.waitFor(() => expect(exits).toEqual([{ id: started.id, status: "exited" }]), { timeout: 8000 });

    const finished = manager.get(started.id, SESSION_A);
    expect(finished?.exitCode).toBe(0);
    expect(finished?.tail).toContain("hello from background");
    expect(finished?.lineCount).toBe(1);
    expect(exits).toEqual([{ id: started.id, status: "exited" }]);

    // The output is genuinely on disk, not just in the in-memory tail preview.
    expect(readFileSync(finished!.outputPath, "utf8")).toContain("hello from background");
  });

  it("marks a command that never ran as failed, not as exited with a null code", async () => {
    const manager = createManager();
    const started = manager.start("echo hi", "/definitely/not/a/real/directory", SESSION_A);

    await vi.waitFor(() => expect(manager.get(started.id, SESSION_A)?.status).toBe("failed"), { timeout: 8000 });
    const failed = manager.get(started.id, SESSION_A);
    expect(failed?.exitCode).toBeNull();
    expect(failed?.error).toBeTruthy();
  });

  it("records a synchronous backend failure and closes its output stream", async () => {
    const { manager, dir } = createManagerWithDir();
    const onExit = vi.fn();
    manager.init(onExit);
    const started = manager.start("unused", process.cwd(), SESSION_A, {
      operations: { exec: () => { throw new Error("synchronous backend failure"); } },
    });
    const stream = vi.mocked(fs.createWriteStream).mock.results.at(-1)?.value as ReturnType<typeof fs.createWriteStream>;

    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
    expect(manager.get(started.id, SESSION_A)).toMatchObject({ status: "failed", error: "synchronous backend failure" });
    expect(stream.closed).toBe(true);
    expect(existsSync(join(dir, started.id + ".journal.json"))).toBe(false);
  });

  it("does not launch a command when its journal cannot be written", async () => {
    const manager = createManager();
    const onExit = vi.fn();
    const exec = vi.fn(async () => ({ exitCode: 0 }));
    manager.init(onExit);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fs.writeFileSync).mockImplementation((...args) => {
      if (String(args[0]).endsWith(".journal.json")) throw new Error("ENOSPC: journal full");
      return actual.writeFileSync(...args);
    });
    try {
      const started = manager.start("unused", process.cwd(), SESSION_A, { operations: { exec } });
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
      expect(exec).not.toHaveBeenCalled();
      expect(manager.get(started.id, SESSION_A)).toMatchObject({ status: "failed", error: "ENOSPC: journal full" });
      const stream = vi.mocked(fs.createWriteStream).mock.results.at(-1)?.value as ReturnType<typeof fs.createWriteStream>;
      expect(stream.closed).toBe(true);
    } finally {
      vi.mocked(fs.writeFileSync).mockImplementation(actual.writeFileSync);
    }
  });


  it("flushes an incomplete final UTF-8 character into the preview", async () => {
    const manager = createManager();
    const onExit = vi.fn();
    manager.init(onExit);
    const started = manager.start("unused", process.cwd(), SESSION_A, {
      operations: { exec: async (_command, _cwd, { onData }) => {
        onData(Buffer.from([0x61, 0xe2, 0x82]));
        return { exitCode: 0 };
      } },
    });

    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
    expect(manager.get(started.id, SESSION_A)?.tail).toBe(readFileSync(started.outputPath, "utf8"));
  });

  it("scopes get/list to the owning session", () => {
    const manager = createManager();
    const started = manager.start(FOREVER, process.cwd(), SESSION_A);

    expect(manager.get(started.id, SESSION_B)).toBeNull();
    expect(manager.list(SESSION_B)).toEqual([]);
    expect(manager.list(SESSION_A).map((task) => task.id)).toEqual([started.id]);
    expect(manager.kill(started.id, SESSION_B)).toBe(false);
  });
  it("kill() stops a running task, marks it killed, notifies once, and is a no-op afterwards", async () => {
    const manager = createManager();
    const exits: BackgroundTask[] = [];
    manager.init((task) => exits.push(task));
    const started = manager.start(FOREVER, process.cwd(), SESSION_A);

    expect(manager.kill(started.id, SESSION_A)).toBe(true);
    await vi.waitFor(() => expect(manager.get(started.id, SESSION_A)?.status).toBe("killed"), { timeout: 8000 });
    await vi.waitFor(() => expect(exits.map((task) => task.status)).toEqual(["killed"]), { timeout: 8000 });
    expect(manager.kill(started.id, SESSION_A)).toBe(false);
  });


  it("writes a task journal and removes it when the task settles", async () => {
    const { manager, dir } = createManagerWithDir();
    const onExit = vi.fn();
    manager.init(onExit);
    let complete!: (result: { exitCode: number }) => void;
    const completion = new Promise<{ exitCode: number }>((resolve) => { complete = resolve; });
    const exec = vi.fn(() => completion);
    const task = manager.start("unused", process.cwd(), SESSION_A, { operations: { exec } });
    const journal = join(dir, `${task.id}.journal.json`);
    const pid = join(dir, `${task.id}.pid`);
    const start = join(dir, `${task.id}.start`);

    // Hold completion so polling cannot miss a short-lived task's journal.
    await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce(), { timeout: 8000 });
    try {
      expect(existsSync(journal)).toBe(true);
    } finally {
      complete({ exitCode: 0 });
    }
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce(), { timeout: 8000 });
    expect(manager.get(task.id, SESSION_A)?.status).toBe("exited");
    expect(existsSync(journal)).toBe(false);
    expect(existsSync(pid)).toBe(false);
    expect(existsSync(start)).toBe(false);

    await manager.clearSession(SESSION_A);
  });
  it("clearSession aborts and removes only that session's tasks, and deletes their output files", async () => {
    const manager = createManager();
    const exits: BackgroundTask[] = [];
    manager.init((task) => exits.push(task));
    const a = manager.start(FOREVER, process.cwd(), SESSION_A);
    const b = manager.start(FOREVER, process.cwd(), SESSION_B);

    await manager.clearSession(SESSION_A);

    expect(exits).toEqual([]);
    expect(manager.get(a.id, SESSION_A)).toBeNull();
    expect(manager.get(b.id, SESSION_B)?.status).toBe("running");
    await vi.waitFor(() => expect(existsSync(a.outputPath)).toBe(false), { timeout: 8000 });
  });
  it.skipIf(process.platform === "win32")("waits for a command's process tree to die before clearing its session", async () => {
    const manager = createManager();
    const pidDir = mkdtempSync(join(tmpdir(), "pi-background-pid-"));
    const pidPath = join(pidDir, "pid");
    const command = `node -e "require('fs').writeFileSync('${pidPath}', String(process.pid)); setInterval(() => {}, 1000)"`;
    const started = manager.start(command, process.cwd(), SESSION_A);

    try {
      await vi.waitFor(() => expect(existsSync(pidPath)).toBe(true), { timeout: 8000 });
      const pid = Number(readFileSync(pidPath, "utf8"));
      expect(pid).toBeGreaterThan(0);

      await manager.clearSession(SESSION_A);
      expect(manager.get(started.id, SESSION_A)).toBeNull();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 8000 });
    } finally {
      await manager.clearSession(SESSION_A);
      rmSync(pidDir, { recursive: true, force: true });
    }
  });

  it("does not leak internals into the task snapshot handed to callers", () => {
    const manager = createManager();
    const started = manager.start(FOREVER, process.cwd(), SESSION_A);

    expect(started).not.toHaveProperty("controller");
    expect(started).not.toHaveProperty("done");
    expect(started).not.toHaveProperty("decoder");
    // Snapshots are copies: mutating one must not reach into the manager's own state.
    (started as { status: string }).status = "tampered";
    expect(manager.get(started.id, SESSION_A)?.status).toBe("running");
  });

  it("still reports completion when metadata cleanup fails", async () => {
    const manager = createManager();
    const exits: BackgroundTask[] = [];
    manager.init((task) => exits.push(task));
    vi.mocked(fs.rmSync).mockImplementationOnce(() => {
      throw new Error("EACCES: simulated metadata cleanup failure");
    });

    manager.start('node -e ""', process.cwd(), SESSION_A);

    await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 8000 });
    expect(exits[0]?.status).toBe("exited");
  });

  it("records a write failure on the task instead of letting the stream error crash the process", async () => {
    const manager = createManager();
    const started = manager.start(FOREVER, process.cwd(), SESSION_A);

    const stream = vi.mocked(fs.createWriteStream).mock.results.at(-1)?.value as ReturnType<typeof fs.createWriteStream>;
    expect(stream.listenerCount("error")).toBeGreaterThan(0);

    // Would be an uncaught exception (killing all of Pi) if the listener were missing or a no-op.
    stream.destroy(new Error("ENOSPC: simulated disk full"));

    await vi.waitFor(() => expect(manager.get(started.id, SESSION_A)).toMatchObject({
      status: "failed", error: expect.stringContaining("simulated disk full"),
    }), { timeout: 8000 });
  });

  it("survives Pi's /reload, which re-evaluates this module and would otherwise orphan tasks", async () => {
    const first = await import("./background-terminal.js");
    const task = first.manager.start(FOREVER, process.cwd(), SESSION_A);

    // Reproduces what Pi's loader does on /reload: re-import with the module cache disabled.
    vi.resetModules();
    const second = await import("./background-terminal.js");

    expect(second.BackgroundManager).not.toBe(first.BackgroundManager); // proves a real re-evaluation
    // A fresh manager over the same pinned task map: the tasks stay reachable, and the new
    // instance's methods come from the code just loaded. Pinning the instance instead kept an
    // old prototype serving calls after an upgrade-reload.
    expect(second.manager).not.toBe(first.manager);
    try {
      expect(second.manager.get(task.id, SESSION_A)?.status).toBe("running");
    } finally {
      await second.manager.clearSession(SESSION_A);
    }
  });

  it("replaces a stale instance that an older copy of this module left on the global", async () => {
    // What happens with an outdated npm cache: the older copy evaluates first and pins an
    // instance without the newer methods; this module must not crash on manager.listAll().
    const KEY = Symbol.for("@bytetrue/pi-background-terminal.manager.v2");
    const stale = { listSession: () => [] } as unknown as BackgroundManager;
    (globalThis as unknown as Record<symbol, unknown>)[KEY] = stale;
    try {
      vi.resetModules();
      const mod = await import("./background-terminal.js");
      expect(mod.manager).not.toBe(stale);
      expect(typeof mod.manager.listAll).toBe("function");
    } finally {
      (globalThis as unknown as Record<symbol, unknown>)[KEY] = undefined;
    }
  });

  it("keeps the tasks an older build pinned, so the first reload after an upgrade does not orphan them", async () => {
    const legacyKey = Symbol.for("@bytetrue/pi-background-terminal.manager.v2");
    const tasksKey = Symbol.for("@bytetrue/pi-background-terminal.tasks");
    const globals = globalThis as unknown as Record<symbol, unknown>;
    const legacyTask = { id: "bg_00000000000000aa", parentSessionId: SESSION_A, status: "running" };
    globals[legacyKey] = { tasks: new Map([[legacyTask.id, legacyTask]]) };
    globals[tasksKey] = undefined;
    try {
      vi.resetModules();
      const mod = await import("./background-terminal.js");
      expect(mod.manager.listAll().map((task) => task.id)).toContain(legacyTask.id);
    } finally {
      globals[legacyKey] = undefined;
      globals[tasksKey] = undefined;
    }
  });

  it("keeps the bytes up to the cap when a chunk crosses it", async () => {
    const manager = createManager();
    const onExit = vi.fn();
    manager.init(onExit);
    const task = manager.start("unused", process.cwd(), SESSION_A, {
      operations: { exec: async (_command, _cwd, { onData }) => {
        await onData(Buffer.alloc(OUTPUT_FILE_CAP_BYTES - 3, 120));
        await onData(Buffer.from("abcdef"));
        await onData(Buffer.from("later output"));
        return { exitCode: 0 };
      } },
    });

    // Flushing a 50 MiB stream can exceed waitFor's 1s default on loaded Windows runners.
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce(), { timeout: 8000 });
    const content = readFileSync(task.outputPath);
    expect(content.subarray(OUTPUT_FILE_CAP_BYTES - 3, OUTPUT_FILE_CAP_BYTES).toString()).toBe("abc");
    expect(content.indexOf("\n[output truncated")).toBe(OUTPUT_FILE_CAP_BYTES);
    expect(manager.get(task.id, SESSION_A)?.tail).toContain("deflater output");
  });

  it("stops writing the output file past the cap and records what was dropped", { timeout: 30_000 }, async () => {
    const manager = createManager();
    // Produce well past the 50 MiB cap, then a distinctive tail, then exit.
    // ~56 MiB of 'x' lines: exceeds the cap; the marker must land and the file must stay bounded.
    const cmd =
      `node -e "for (let i = 0; i < 56; i++) process.stdout.write(Buffer.alloc(1024*1024, 120).toString()); console.log('TAIL-MARK')"`;
    const task = manager.start(cmd, process.cwd(), SESSION_A);
    await vi.waitFor(() => expect(manager.get(task.id, SESSION_A)?.status).not.toBe("running"), { timeout: 25_000 });
    const settled = manager.get(task.id, SESSION_A)!;
    const content = readFileSync(task.outputPath, "utf8");
    expect(content.indexOf("\n[output truncated")).toBe(OUTPUT_FILE_CAP_BYTES);
    expect(content).toContain("output truncated");
    expect(content).toContain("bytes dropped");
    expect(content).not.toContain("TAIL-MARK");
    expect(content.length).toBeLessThan(OUTPUT_FILE_CAP_BYTES + 4096);
    expect(settled.lineCount).toBeGreaterThan(0);
    await manager.clearSession(SESSION_A);
  });
});
