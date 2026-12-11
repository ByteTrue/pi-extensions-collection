import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { reapSubagentOrphans, rehydrateInterruptedTask, SUBAGENT_ORPHAN_DIR } from "./subagent.js";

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
});
