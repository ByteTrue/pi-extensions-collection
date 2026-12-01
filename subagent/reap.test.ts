import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { reapSubagentOrphans, SUBAGENT_ORPHAN_DIR } from "./subagent.js";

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
    const journal = writeJournal(sessionId, childPid, 999_999);
    try {
      expect(alive(childPid)).toBe(true);
      await reapSubagentOrphans();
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
    const journal = writeJournal(sessionId, childPid, process.pid);
    try {
      await reapSubagentOrphans();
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
    const journal = writeJournal(sessionId, childPid, 999_999, SUBAGENT_ORPHAN_DIR, { sessionId: undefined });
    try {
      await reapSubagentOrphans();
      expect(alive(childPid)).toBe(true);
      expect(existsSync(journal)).toBe(true);
    } finally {
      killTree(childPid);
      rmSync(journal, { force: true });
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
