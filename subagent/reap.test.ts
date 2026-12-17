import childProcess, { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, describe, expect, it, vi } from "vitest";
import { reapSubagentOrphans, rehydrateInterruptedTask, runPi, SUBAGENT_ORPHAN_DIR, type RunState } from "./subagent.js";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const isWindows = process.platform === "win32";

function spawnSleeper(sessionId: string) {
  return spawn(process.execPath, ["-e", `setInterval(() => {}, 1000) // --session ${sessionId}`], {
    detached: !isWindows,
    stdio: "ignore",
    windowsHide: true,
  });
}

function killTree(pid: number): void {
  if (isWindows) {
    try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch {}
  try { process.kill(pid, "SIGKILL"); } catch {}
}

function writeJournal(
  sessionId: string,
  childPid: number,
  ownerPid: number,
  dir = SUBAGENT_ORPHAN_DIR,
  overrides: Record<string, unknown> = {},
): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const journal = join(dir, `sub_${sessionId}.journal.json`);
  writeFileSync(
    journal,
    JSON.stringify({ sessionId, ownerPid, childPid, startedAt: Date.now(), ...overrides }),
  );
  return journal;
}

const privateRoot = mkdtempSync(join(tmpdir(), "pi-subagent-reap-private-"));

describe("reapSubagentOrphans", () => {
  it.each(["owner", "child"])("retains journals when the %s liveness probe is inconclusive", async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-uncertain-process-"));
    const journal = writeJournal("sub_uncertain", 999_998, 999_999, dir);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      throw Object.assign(new Error("probe failed"), { code: kind === "child" && pid === 999_999 ? "ESRCH" : "EPERM" });
    });
    try {
      await reapSubagentOrphans(dir);
      expect(existsSync(journal)).toBe(true);
      expect(kill.mock.calls.every((call) => call[1] === 0)).toBe(true);
    } finally {
      kill.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills a child whose owner is gone and removes its journal", { timeout: 15_000 }, async () => {
    const sessionId = `sub_reap_${Date.now()}`;
    const child = spawnSleeper(sessionId);
    const childPid = child.pid!;
    const journal = writeJournal(sessionId, childPid, 999_999, privateRoot);
    try {
      expect(alive(childPid)).toBe(true);
      await reapSubagentOrphans(privateRoot);
      await vi.waitFor(() => expect(alive(childPid)).toBe(false), { timeout: 8000 });
      expect(existsSync(journal)).toBe(false);
    } finally {
      killTree(childPid);
      rmSync(journal, { force: true });
    }
  });

  it("leaves a child alone while its owner is alive", async () => {
    const sessionId = `sub_live_${Date.now()}`;
    const child = spawnSleeper(sessionId);
    const childPid = child.pid!;
    const journal = writeJournal(sessionId, childPid, process.pid, privateRoot);
    try {
      await reapSubagentOrphans(privateRoot);
      expect(alive(childPid)).toBe(true);
    } finally {
      killTree(childPid);
      rmSync(journal, { force: true });
    }
  });

  it("does not kill a process when the journal has no session id", async () => {
    const sessionId = `sub_missing_${Date.now()}`;
    const child = spawnSleeper(sessionId);
    const childPid = child.pid!;
    const journal = writeJournal(sessionId, childPid, 999_999, privateRoot, { sessionId: undefined });
    try {
      await reapSubagentOrphans(privateRoot);
      expect(alive(childPid)).toBe(true);
      expect(existsSync(journal)).toBe(true);
    } finally {
      killTree(childPid);
      rmSync(journal, { force: true });
    }
  });

  it("finalizes a running async-run directory whose owner is dead as an interrupted, partial failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-async-run-interrupted-"));
    try {
      const run = join(dir, "run-2147483647-ABC123");
      mkdirSync(run);
      const steps = [{ agent: "explore", sessionFile: join(dir, "test_sub_x.jsonl") }];
      writeFileSync(join(run, "status.json"), JSON.stringify({ state: "running", steps, pid: 2147483647 }));
      await reapSubagentOrphans(dir);
      expect(existsSync(run)).toBe(true);
      expect(JSON.parse(readFileSync(join(run, "status.json"), "utf8"))).toMatchObject({
        state: "failed",
        partial: true,
        limitReason: "interrupted",
        steps,
        endedAt: expect.any(Number),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a rehydrated interrupted task, so a restarted session learns it died", () => {
    // The tool's contract says the exit arrives as a message. A run the previous process left
    // interrupted used to come back with notifyOnExit: false, so the parent never found out.
    const dir = mkdtempSync(join(tmpdir(), "subagent-rehydrate-"));
    try {
      const run = join(dir, "run-2147483648-DEAD01");
      mkdirSync(run);
      writeFileSync(join(run, "status.json"), JSON.stringify({ state: "failed", limitReason: "interrupted", endedAt: 1 }));
      writeFileSync(
        join(run, "continuation.json"),
        JSON.stringify({ taskId: "sub_rehydrated01", parentSessionId: "parent-rehydrate", sessionId: "sub_a815ed4698d7", agent: "explore", description: "Interrupted task" }),
      );
      const record = rehydrateInterruptedTask("sub_rehydrated01", "parent-rehydrate", dir);
      expect(record).toBeDefined();
      expect(record!.status).toBe("failed");
      expect(record!.limitReason).toBe("interrupted");
      expect(record!.notifyOnExit).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to rehydrate a continuation with no child session", () => {
    // Without the session id there is nothing to continue: the caller would start a new child
    // under an id that already belongs to a settled task.
    const dir = mkdtempSync(join(tmpdir(), "subagent-rehydrate-nosession-"));
    try {
      const run = join(dir, "run-2147483649-DEAD02");
      mkdirSync(run);
      writeFileSync(join(run, "status.json"), JSON.stringify({ state: "failed", limitReason: "interrupted", endedAt: 1 }));
      writeFileSync(
        join(run, "continuation.json"),
        JSON.stringify({ taskId: "sub_rehydrated02", parentSessionId: "parent-rehydrate", agent: "explore" }),
      );
      expect(rehydrateInterruptedTask("sub_rehydrated02", "parent-rehydrate", dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a running async-run directory alone while its owner is alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-async-run-live-"));
    try {
      const run = join(dir, `run-${process.pid}-ABC123`);
      mkdirSync(run);
      const snapshot = JSON.stringify({ state: "running", steps: [{ agent: "explore" }] });
      writeFileSync(join(run, "status.json"), snapshot);
      await reapSubagentOrphans(dir);
      expect(readFileSync(join(run, "status.json"), "utf8")).toBe(snapshot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaps aged async-run directories whose owner is dead", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-async-run-reap-"));
    try {
      const run = join(dir, "run-2147483647-ABC123");
      mkdirSync(run);
      writeFileSync(join(run, "status.json"), JSON.stringify({ state: "complete" }));
      const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      utimesSync(run, past, past);
      await reapSubagentOrphans(dir);
      expect(existsSync(run)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills a dead child's detached Background Tasks before dropping its journal", async () => {
    // A Subagent child can start a Background Task, which is detached into its own process
    // group. Once the child is gone, killing its group cannot reach that shell; the reaper must
    // cascade through the background journal owned by the child pid.
    const dir = mkdtempSync(join(tmpdir(), "subagent-bg-cascade-"));
    const bgDir = join(tmpdir(), "background-terminal");
    const child = spawnSleeper("sub_bg_child");
    const shell = spawnSleeper("sub_bg_shell");
    const childPid = child.pid!;
    const shellPid = shell.pid!;
    const sessionId = "sub_bg_cascade";
    const journal = writeJournal(sessionId, childPid, 999_999, dir);
    const taskId = "bg_abcdefabcdefabcd";
    const bgJournal = join(bgDir, `${taskId}.journal.json`);
    const bgPid = join(bgDir, `${taskId}.pid`);
    const bgLog = join(bgDir, `${taskId}.log`);
    try {
      killTree(childPid);
      await vi.waitFor(() => expect(alive(childPid)).toBe(false), { timeout: 8000 });
      mkdirSync(bgDir, { recursive: true });
      writeFileSync(bgLog, "from background\n");
      writeFileSync(bgPid, `${shellPid}\n`);
      writeFileSync(bgJournal, JSON.stringify({
        taskId,
        ownerPid: childPid,
        command: "sleep 30",
        outputPath: bgLog,
        pidPath: bgPid,
        startedAt: Date.now(),
        parentSessionId: "child-session",
      }));
      expect(alive(shellPid)).toBe(true);

      await reapSubagentOrphans(dir);

      await vi.waitFor(() => expect(alive(shellPid)).toBe(false), { timeout: 8000 });
      expect(existsSync(bgJournal)).toBe(false);
      expect(existsSync(bgPid)).toBe(false);
      expect(existsSync(bgLog)).toBe(true);
      expect(existsSync(journal)).toBe(false);
    } finally {
      killTree(childPid);
      killTree(shellPid);
      rmSync(journal, { force: true });
      rmSync(bgJournal, { force: true });
      rmSync(bgPid, { force: true });
      rmSync(bgLog, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a live owner pid with a different start time as reused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-owner-reuse-"));
    const child = spawnSleeper("sub_owner_reuse");
    const childPid = child.pid!;
    const sessionId = "sub_owner_reuse";
    const journal = writeJournal(sessionId, childPid, process.pid, dir, {
      ownerStartMs: 1,
    });
    try {
      await reapSubagentOrphans(dir);
      await vi.waitFor(() => expect(alive(childPid)).toBe(false), { timeout: 8000 });
      expect(existsSync(journal)).toBe(false);
    } finally {
      killTree(childPid);
      rmSync(journal, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it("waits for the child's Background Tasks to be cleaned up before runPi settles on close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-close-cascade-"));
    const bgDir = join(tmpdir(), "background-terminal");
    mkdirSync(bgDir, { recursive: true });
    const childPid = 2147483646;
    const taskId = "bg_1234567890abcdef";
    const bgJournal = join(bgDir, `${taskId}.journal.json`);
    const bgPid = join(bgDir, `${taskId}.pid`);
    const bgLog = join(bgDir, `${taskId}.log`);
    let child: (EventEmitter & { pid: number; exitCode: number | null; signalCode: null; stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> }) | undefined;
    try {
      writeFileSync(bgLog, "");
      // A dead pid: cleanup removes the metadata without spawning a kill, letting this test
      // focus on runPi waiting for the background-cleanup pass before settling.
      writeFileSync(bgPid, "2147483645\n");
      writeFileSync(bgJournal, JSON.stringify({
        taskId,
        ownerPid: childPid,
        command: "sleep 30",
        outputPath: bgLog,
        pidPath: bgPid,
        startedAt: Date.now(),
        parentSessionId: "child-session",
      }));
      child = Object.assign(new EventEmitter(), {
        pid: childPid,
        exitCode: null as number | null,
        signalCode: null,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      vi.spyOn(childProcess, "spawn").mockImplementation(() => child as unknown as childProcess.ChildProcess);
      syncBuiltinESMExports();

      const state: RunState = {
        id: "close-cascade",
        agent: "tester",
        prompt: "test",
        sessionId: "sub_close_cascade",
        status: "pending",
        finalText: "",
        textTail: "",
        thinkingTail: "",
        stderrTail: "",
        tools: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ctxTokens: 0, turns: 0 },
      };
      const result = runPi(dir, "test", {}, state, () => {});
      child.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      }) + "\n");
      child.emit("close", 0);

      await expect(result).resolves.toMatchObject({ failed: false });
      expect(existsSync(bgJournal)).toBe(false);
      expect(existsSync(bgPid)).toBe(false);
    } finally {
      child?.emit("close", 0);
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      for (const path of [bgJournal, bgPid, bgLog]) rmSync(path, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
