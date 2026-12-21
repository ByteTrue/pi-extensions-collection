import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backgroundTaskDir,
  createKillRetryScheduler,
  createProcessSupervisor,
  describeOutputLog,
  killRetryDelayMs,
  parseLinuxStartTime,
  PROCESS_START_TOLERANCE_MS,
  registerProcessExitRegistry,
  subagentOrphanDir,
  type ProcessLiveness,
  type ProcessOsAdapter,
} from "../shared/process-supervision.js";

const tempDirs: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "process-supervision-"));
  tempDirs.push(root);
  return root;
}

interface FakeOsControls {
  os: ProcessOsAdapter;
  setTime(ms: number): void;
  setProbe(pid: number, state: ProcessLiveness): void;
  setGroupProbe(pid: number, state: ProcessLiveness): void;
  signals: Array<{ target: "pid" | "group"; pid: number; sig: NodeJS.Signals }>;
  execCalls: Array<{ file: string; args: string[] }>;
  detachedCalls: Array<{ file: string; args: string[] }>;
  procFiles: Map<string, string>;
  onSignal?: (target: "pid" | "group", pid: number, sig: NodeJS.Signals) => void;
  onExecFile?: (file: string, args: string[]) => Promise<string>;
  onSpawnDetached?: (file: string, args: string[]) => void;
}

function createFakeOs(overrides: Partial<Pick<ProcessOsAdapter, "platform" | "pid">> & { now?: number; uptimeSeconds?: number } = {}): FakeOsControls {
  let nowMs = overrides.now ?? 1_700_000_000_000;
  const probes = new Map<number, ProcessLiveness>();
  const groupProbes = new Map<number, ProcessLiveness>();
  const signals: FakeOsControls["signals"] = [];
  const execCalls: FakeOsControls["execCalls"] = [];
  const detachedCalls: FakeOsControls["detachedCalls"] = [];
  const procFiles = new Map<string, string>();
  const controls: FakeOsControls = {
    signals,
    execCalls,
    detachedCalls,
    procFiles,
    setTime(ms) {
      nowMs = ms;
    },
    setProbe(pid, state) {
      probes.set(pid, state);
    },
    setGroupProbe(pid, state) {
      groupProbes.set(pid, state);
    },
    os: {
      platform: overrides.platform ?? "linux",
      pid: overrides.pid ?? 4000,
      now: () => nowMs,
      uptimeSeconds: () => overrides.uptimeSeconds ?? 120,
      probe: (pid) => probes.get(pid) ?? "dead",
      probeGroup: (pid) => groupProbes.get(pid) ?? "dead",
      signal: (pid, sig) => {
        signals.push({ target: "pid", pid, sig });
        controls.onSignal?.("pid", pid, sig);
      },
      signalGroup: (pid, sig) => {
        signals.push({ target: "group", pid, sig });
        controls.onSignal?.("group", pid, sig);
      },
      execFile: async (file, args) => {
        execCalls.push({ file, args });
        if (controls.onExecFile) return controls.onExecFile(file, args);
        return "";
      },
      spawnDetached: (file, args) => {
        detachedCalls.push({ file, args });
        controls.onSpawnDetached?.(file, args);
      },
      readProcFile: (path) => {
        const value = procFiles.get(path);
        if (value === undefined) {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        }
        return value;
      },
      sleep: async (ms) => {
        nowMs += ms;
      },
    },
  };
  return controls;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("process supervision probes and tree termination", () => {
  it("parses Linux /proc/<pid>/stat starttime when comm contains spaces and parentheses", () => {
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    const stat = `4321 (node (worker) pool) ${beforeStart} 987654 0 0`;
    expect(parseLinuxStartTime(stat)).toBe(987654);
    expect(parseLinuxStartTime("not a stat line")).toBeUndefined();
  });

  it("reports three-state liveness and never confirms death on unknown probes", async () => {
    const fake = createFakeOs({ platform: "linux" });
    fake.setProbe(101, "alive");
    fake.setProbe(102, "dead");
    fake.setProbe(103, "unknown");
    fake.setGroupProbe(103, "unknown");
    const supervisor = createProcessSupervisor({ stateRoot: makeRoot(), os: fake.os });

    expect(supervisor.probe(101)).toBe("alive");
    expect(supervisor.probe(102)).toBe("dead");
    expect(supervisor.probe(103)).toBe("unknown");
    expect(supervisor.probeGroup(103)).toBe("unknown");

    // Signal fails and probe is inconclusive -> killTree must return false so journals stay.
    fake.onSignal = () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    await expect(supervisor.killTree(103)).resolves.toBe(false);
    // Even if signal succeeded, an unknown probe after signalling cannot confirm death.
    fake.onSignal = undefined;
    await expect(supervisor.killTree(103)).resolves.toBe(false);
  });

  it("falls back to direct SIGKILL on POSIX when group signalling fails and confirms death", async () => {
    const fake = createFakeOs({ platform: "linux" });
    fake.setProbe(202, "alive");
    fake.onSignal = (target, pid, sig) => {
      if (target === "group") throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      if (target === "pid" && sig === "SIGKILL") fake.setProbe(pid, "dead");
    };
    const supervisor = createProcessSupervisor({ stateRoot: makeRoot(), os: fake.os });

    await expect(supervisor.killTree(202)).resolves.toBe(true);
    expect(fake.signals).toEqual([
      { target: "group", pid: 202, sig: "SIGKILL" },
      { target: "pid", pid: 202, sig: "SIGKILL" },
    ]);
  });

  it("sends SIGSTOP before SIGKILL on darwin and falls back on win32 taskkill failure", async () => {
    const darwin = createFakeOs({ platform: "darwin" });
    darwin.setProbe(303, "alive");
    darwin.setGroupProbe(303, "alive");
    darwin.onSignal = (target, pid, sig) => {
      if (target === "group" && sig === "SIGKILL") {
        darwin.setProbe(pid, "dead");
        darwin.setGroupProbe(pid, "dead");
      }
    };
    const darwinSup = createProcessSupervisor({ stateRoot: makeRoot(), os: darwin.os });
    await expect(darwinSup.killTree(303)).resolves.toBe(true);
    expect(darwin.signals).toEqual([
      { target: "group", pid: 303, sig: "SIGSTOP" },
      { target: "group", pid: 303, sig: "SIGKILL" },
    ]);

    const win = createFakeOs({ platform: "win32" });
    win.setProbe(404, "alive");
    win.onExecFile = async () => {
      throw new Error("taskkill failed");
    };
    win.onSignal = (target, pid, sig) => {
      if (target === "pid" && sig === "SIGKILL") win.setProbe(pid, "dead");
    };
    const winSup = createProcessSupervisor({ stateRoot: makeRoot(), os: win.os });
    await expect(winSup.killTree(404)).resolves.toBe(true);
    expect(win.execCalls[0]?.args).toEqual(["/PID", "404", "/T", "/F"]);
    expect(win.signals).toEqual([{ target: "pid", pid: 404, sig: "SIGKILL" }]);
  });

  it("returns false when win32 taskkill and direct kill both fail to terminate an alive process", async () => {
    const win = createFakeOs({ platform: "win32" });
    win.setProbe(405, "alive");
    win.onExecFile = async () => {
      throw new Error("EACCES");
    };
    win.onSignal = () => {
      throw new Error("EPERM");
    };
    const supervisor = createProcessSupervisor({ stateRoot: makeRoot(), os: win.os });
    await expect(supervisor.killTree(405)).resolves.toBe(false);
  });

  it("rejects invalid pids and handles sync/exit kills per platform", () => {
    const posix = createFakeOs({ platform: "linux" });
    posix.onSignal = (target) => {
      if (target === "group") throw new Error("EPERM");
    };
    const posixSup = createProcessSupervisor({ stateRoot: makeRoot(), os: posix.os });
    expect(posixSup.killTreeSync(0)).toBe(false);
    expect(posixSup.killTreeSync(-1)).toBe(false);
    expect(posixSup.killTreeSync(505)).toBe(true);
    expect(posixSup.killTreeOnExit(506)).toBe(true);

    const win = createFakeOs({ platform: "win32" });
    const winSup = createProcessSupervisor({ stateRoot: makeRoot(), os: win.os });
    expect(winSup.killTreeSync(505)).toBe(false);
    expect(winSup.killTreeOnExit(505)).toBe(true);
    expect(win.detachedCalls[0]?.args).toEqual(["/PID", "505", "/T", "/F"]);
    win.onSpawnDetached = () => {
      throw new Error("spawn failed");
    };
    expect(winSup.killTreeOnExit(506)).toBe(false);
  });

  it("computes start times across platforms, memoises matcher queries, and shortcuts current pid", async () => {
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    const linux = createFakeOs({ platform: "linux", pid: 4000, now: 1_700_000_120_000, uptimeSeconds: 120 });
    linux.procFiles.set("/proc/stat", "cpu 0 0\nbtime 1700000000\n");
    linux.procFiles.set("/proc/500/stat", `500 (node) ${beforeStart} 1000 0 0`);
    const linuxSup = createProcessSupervisor({ stateRoot: makeRoot(), os: linux.os });

    expect(linuxSup.approximateStartMs()).toBe(1_700_000_000_000);
    await expect(linuxSup.processStartTimeMs(500)).resolves.toBe(1_700_000_010_000);
    expect(linuxSup.processStartMatchesSync(500, 1_700_000_010_000 + PROCESS_START_TOLERANCE_MS)).toBe(true);
    expect(linuxSup.processStartMatchesSync(500, 1)).toBe(false);

    const matcher = linuxSup.createStartMatcher();
    await expect(matcher(4000, 1_700_000_000_000)).resolves.toBe(true);
    await expect(matcher(4000, 1)).resolves.toBe(false);

    const darwin = createFakeOs({ platform: "darwin" });
    darwin.onExecFile = async () => "Sat Dec 19 10:00:00 2026\n";
    const darwinSup = createProcessSupervisor({ stateRoot: makeRoot(), os: darwin.os });
    const darwinMatcher = darwinSup.createStartMatcher();
    const expectedDarwinMs = Date.parse("Sat Dec 19 10:00:00 2026");
    await expect(darwinMatcher(600, expectedDarwinMs)).resolves.toBe(true);
    await expect(darwinMatcher(600, expectedDarwinMs)).resolves.toBe(true);
    expect(darwin.execCalls).toHaveLength(1);
    expect(darwinSup.processStartMatchesSync(600, expectedDarwinMs)).toBeUndefined();

    const win = createFakeOs({ platform: "win32" });
    win.onExecFile = async () => "1700000050000\n";
    const winSup = createProcessSupervisor({ stateRoot: makeRoot(), os: win.os });
    await expect(winSup.processStartTimeMs(700)).resolves.toBe(1_700_000_050_000);

    const bsd = createFakeOs({ platform: "freebsd" });
    const bsdSup = createProcessSupervisor({ stateRoot: makeRoot(), os: bsd.os });
    await expect(bsdSup.processStartMatches(1234, 1)).resolves.toBeUndefined();
  });

  it("backs off kill retries exponentially up to the capped step and deduplicates or cancels timers", async () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(killRetryDelayMs)).toEqual([200, 400, 800, 1600, 3200, 3200, 3200]);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ranAt: number[] = [];
    let elapsed = 0;
    const retry = createKillRetryScheduler(() => {
      ranAt.push(elapsed);
      if (ranAt.length < 3) retry.schedule();
    });

    retry.schedule();
    retry.schedule(); // duplicate schedule while armed is ignored
    await vi.advanceTimersByTimeAsync(199);
    elapsed = 199;
    expect(ranAt).toEqual([]);
    elapsed = 200;
    await vi.advanceTimersByTimeAsync(1);
    expect(ranAt).toEqual([200]);
    elapsed = 600;
    await vi.advanceTimersByTimeAsync(400);
    expect(ranAt).toEqual([200, 600]);
    elapsed = 1400;
    await vi.advanceTimersByTimeAsync(800);
    expect(ranAt).toEqual([200, 600, 1400]);

    retry.schedule();
    retry.cancel();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ranAt).toEqual([200, 600, 1400]);
  });

  it("registers one process exit hook per symbol pair across reloads and invokes active entries", () => {
    const entriesKey = Symbol(`test.exit.entries.${Date.now()}`);
    const hookKey = Symbol(`test.exit.hook.${Date.now()}`);
    const before = process.listeners("exit");
    const calls: number[] = [];

    const firstMap = registerProcessExitRegistry<() => void>(entriesKey, hookKey, (killTree) => killTree());
    const afterFirst = process.listeners("exit");
    const secondMap = registerProcessExitRegistry<() => void>(entriesKey, hookKey, (killTree) => killTree());

    expect(secondMap).toBe(firstMap);
    expect(afterFirst.length).toBe(before.length + 1);
    const addedHook = afterFirst.find((listener) => !before.includes(listener));
    expect(addedHook).toBeDefined();
    expect(String(addedHook)).toContain("killTree");

    try {
      firstMap.set(11, () => calls.push(11));
      secondMap.set(22, () => calls.push(22));
      addedHook!(0);
      expect(calls).toEqual([11, 22]);
    } finally {
      firstMap.clear();
      if (addedHook) process.removeListener("exit", addedHook);
    }
  });

  it("resolves state roots dynamically rather than freezing tmpdir at import time", () => {
    const root = makeRoot();
    expect(backgroundTaskDir(root)).toBe(join(root, "background-terminal"));
    expect(subagentOrphanDir(root)).toBe(join(root, "pi-subagent"));

    const originalTmp = process.env.TMP;
    const originalTmpdir = process.env.TMPDIR;
    const originalTemp = process.env.TEMP;
    try {
      const dynamicRoot = makeRoot();
      if (process.platform === "win32") {
        process.env.TEMP = dynamicRoot;
        process.env.TMP = dynamicRoot;
      } else {
        process.env.TMPDIR = dynamicRoot;
      }
      expect(backgroundTaskDir()).toBe(join(dynamicRoot, "background-terminal"));
      expect(subagentOrphanDir()).toBe(join(dynamicRoot, "pi-subagent"));
    } finally {
      if (originalTmp === undefined) delete process.env.TMP;
      else process.env.TMP = originalTmp;
      if (originalTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpdir;
      if (originalTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = originalTemp;
    }
  });
});

function writeBgFixture(
  dir: string,
  id: string,
  overrides: Record<string, unknown> = {},
  options: { pid?: string | null; log?: string | null } = {},
): { journalPath: string; pidPath: string; logPath: string } {
  mkdirSync(dir, { recursive: true });
  const journalPath = join(dir, `${id}.journal.json`);
  const pidPath = join(dir, `${id}.pid`);
  const logPath = join(dir, `${id}.log`);
  if (options.log !== null) writeFileSync(logPath, options.log ?? "line one\nline two\n");
  if (options.pid !== null) writeFileSync(pidPath, options.pid ?? "777\n");
  writeFileSync(
    journalPath,
    JSON.stringify({
      taskId: id,
      ownerPid: 555,
      command: "npm test",
      outputPath: logPath,
      pidPath,
      startedAt: 1_700_000_000_000,
      parentSessionId: "session-a",
      cwd: "/work",
      ...overrides,
    }),
  );
  return { journalPath, pidPath, logPath };
}

describe("background Process Journal supervision", () => {
  it("writes and reads valid journals while pinning paths inside the background directory", () => {
    const root = makeRoot();
    const fake = createFakeOs({ pid: 900, now: 1_700_000_120_000, uptimeSeconds: 120 });
    const sup = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const bgDir = sup.backgroundDir();
    const id = "bg_0123456789abcdef";

    const journalPath = sup.writeBackgroundJournal({
      taskId: id,
      command: "echo hi",
      outputPath: join(bgDir, `${id}.log`),
      pidPath: join(bgDir, `${id}.pid`),
      parentSessionId: "sess-1",
      parentSessionFile: "/sessions/owner.jsonl",
      cwd: "/repo",
    });

    expect(journalPath).toBe(join(bgDir, `${id}.journal.json`));
    expect(JSON.parse(readFileSync(journalPath, "utf8"))).toMatchObject({
      taskId: id,
      ownerPid: 900,
      ownerStartMs: 1_700_000_000_000,
      startedAt: 1_700_000_120_000,
      command: "echo hi",
      parentSessionId: "sess-1",
      parentSessionFile: "/sessions/owner.jsonl",
      cwd: "/repo",
    });

    // External outputPath/pidPath inside a journal must never be trusted.
    const hostileId = "bg_deadbeefdeadbeef";
    const outsidePath = join(root, "outside");
    writeFileSync(outsidePath, "keep");
    writeBgFixture(bgDir, hostileId, { outputPath: outsidePath, pidPath: outsidePath });
    // Corrupt and mismatched journals are skipped.
    writeFileSync(join(bgDir, "bg_1111111111111111.journal.json"), "{broken");
    writeBgFixture(bgDir, "bg_2222222222222222", { taskId: "bg_wrong" });
    writeBgFixture(bgDir, "bg_3333333333333333", { ownerPid: -1 });
    writeFileSync(join(bgDir, "bg_short.journal.json"), JSON.stringify({ taskId: "bg_short", ownerPid: 1 }));

    const records = sup.readBackgroundJournals();
    expect(records.map((r) => r.taskId).sort()).toEqual([id, hostileId]);
    const hostile = records.find((r) => r.taskId === hostileId)!;
    expect(hostile.outputPath).toBe(join(bgDir, `${hostileId}.log`));
    expect(hostile.pidPath).toBe(join(bgDir, `${hostileId}.pid`));

    sup.updateBackgroundJournalIdentity(journalPath, { childStartMs: 1_700_000_120_500 });
    expect(JSON.parse(readFileSync(journalPath, "utf8"))).toMatchObject({ childStartMs: 1_700_000_120_500 });
    expect(() => sup.updateBackgroundJournalIdentity(join(bgDir, "bg_ffffffffffffffff.journal.json"), { childStartMs: 1 })).not.toThrow();
  });

  it("handles unknown liveness, unreadable pid, startup grace, pid reuse, owner mismatch, and kill failure in owned cleanup", async () => {
    const root = makeRoot();
    const fake = createFakeOs({ platform: "linux", now: 1_700_000_020_000 });
    const sup = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const bgDir = sup.backgroundDir();
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    fake.procFiles.set("/proc/stat", "btime 1700000000\n");

    // 1. Unknown liveness probe -> retained & pending, never killed.
    fake.setProbe(1001, "unknown");
    const unknownTask = writeBgFixture(bgDir, "bg_0000000000000001", { ownerPid: 555, startedAt: 1_700_000_000_000 }, { pid: "1001\n" });

    // 2. Unreadable pid path (directory) -> retained & pending.
    const unreadableTask = writeBgFixture(bgDir, "bg_0000000000000002", { ownerPid: 555, startedAt: 1_700_000_000_000 }, { pid: null });
    mkdirSync(unreadableTask.pidPath);

    // 3. Missing pid inside startup grace -> retained & pending.
    const freshTask = writeBgFixture(bgDir, "bg_0000000000000003", { ownerPid: 555, startedAt: 1_700_000_015_000 }, { pid: null });

    // 4. Missing pid past startup grace -> metadata removed.
    const staleMissingTask = writeBgFixture(bgDir, "bg_0000000000000004", { ownerPid: 555, startedAt: 1_700_000_000_000 }, { pid: null });

    // 5. Dead child -> metadata removed.
    fake.setProbe(1005, "dead");
    const deadTask = writeBgFixture(bgDir, "bg_0000000000000005", { ownerPid: 555, startedAt: 1_700_000_000_000 }, { pid: "1005\n" });

    // 6. Reused child pid -> metadata removed without killing.
    fake.setProbe(1006, "alive");
    fake.procFiles.set("/proc/1006/stat", `1006 (stranger) ${beforeStart} 99999 0 0`);
    const reusedChildTask = writeBgFixture(bgDir, "bg_0000000000000006", { ownerPid: 555, startedAt: 1_700_000_000_000, childStartMs: 1_700_000_000_000 }, { pid: "1006\n" });

    // 7. Owner start mismatch -> left untouched.
    fake.setProbe(1007, "alive");
    const otherOwnerTask = writeBgFixture(bgDir, "bg_0000000000000007", { ownerPid: 555, ownerStartMs: 1_700_000_500_000 }, { pid: "1007\n" });

    // 8. Kill fails -> retained & pending.
    fake.setProbe(1008, "alive");
    const failedKillTask = writeBgFixture(bgDir, "bg_0000000000000008", { ownerPid: 555, startedAt: 1_700_000_000_000 }, { pid: "1008\n" });

    const result = await sup.killOwnedBackgroundTasks(555, {
      ownerStartMs: 1_700_000_000_000,
      killTree: async (pid) => pid !== 1008,
    });

    expect(result).toEqual({ killed: 0, pending: 4 });
    expect(fake.signals).toEqual([]);
    expect(existsSync(unknownTask.journalPath)).toBe(true);
    expect(existsSync(unreadableTask.journalPath)).toBe(true);
    expect(existsSync(freshTask.journalPath)).toBe(true);
    expect(existsSync(failedKillTask.journalPath)).toBe(true);
    expect(existsSync(otherOwnerTask.journalPath)).toBe(true);
    expect(existsSync(staleMissingTask.journalPath)).toBe(false);
    expect(existsSync(deadTask.journalPath)).toBe(false);
    expect(existsSync(reusedChildTask.journalPath)).toBe(false);
    expect(existsSync(reusedChildTask.logPath)).toBe(true);
  });

  it("skips unknown probes and reused child pids during synchronous exit cascade", () => {
    const root = makeRoot();
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    const linux = createFakeOs({ platform: "linux" });
    linux.procFiles.set("/proc/stat", "btime 1700000000\n");
    linux.procFiles.set("/proc/2002/stat", `2002 (stranger) ${beforeStart} 99999 0 0`);
    linux.setProbe(2001, "unknown");
    linux.setProbe(2002, "alive");
    linux.setProbe(2003, "alive");
    const linuxSup = createProcessSupervisor({ stateRoot: root, os: linux.os });
    const bgDir = linuxSup.backgroundDir();

    writeBgFixture(bgDir, "bg_1000000000000001", { ownerPid: 888 }, { pid: "2001\n" });
    writeBgFixture(bgDir, "bg_1000000000000002", { ownerPid: 888, childStartMs: 1_700_000_000_000 }, { pid: "2002\n" });
    const liveTask = writeBgFixture(bgDir, "bg_1000000000000003", { ownerPid: 888 }, { pid: "2003\n" });

    expect(linuxSup.killOwnedBackgroundTasksSync(888)).toBe(1);
    expect(linux.signals).toEqual([{ target: "group", pid: 2003, sig: "SIGKILL" }]);
    expect(existsSync(liveTask.journalPath)).toBe(true);

    const win = createFakeOs({ platform: "win32" });
    win.setProbe(2003, "alive");
    const winSup = createProcessSupervisor({ stateRoot: root, os: win.os });
    expect(winSup.killOwnedBackgroundTasksSync(888)).toBe(1);
    expect(win.detachedCalls[0]?.args).toEqual(["/PID", "2003", "/T", "/F"]);
  });

  it("reaps background orphans conservatively across unknown probes, owner reuse, child reuse, startup grace, and notice failures", async () => {
    const root = makeRoot();
    const fake = createFakeOs({ platform: "linux", now: 1_700_000_020_000 });
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    fake.procFiles.set("/proc/stat", "btime 1700000000\n");
    const sup = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const bgDir = sup.backgroundDir();

    // Owner unknown -> retained.
    fake.setProbe(601, "unknown");
    const unknownOwner = writeBgFixture(bgDir, "bg_a000000000000001", { ownerPid: 601 });
    // Owner alive without ownerStartMs -> retained.
    fake.setProbe(602, "alive");
    const liveOwnerNoStart = writeBgFixture(bgDir, "bg_a000000000000002", { ownerPid: 602 });
    // Child unknown -> retained even though owner is dead.
    fake.setProbe(603, "dead");
    fake.setProbe(3003, "unknown");
    const unknownChild = writeBgFixture(bgDir, "bg_a000000000000003", { ownerPid: 603 }, { pid: "3003\n" });
    // Missing pid inside startup grace -> retained.
    const freshMissing = writeBgFixture(bgDir, "bg_a000000000000004", { ownerPid: 603, startedAt: 1_700_000_015_000 }, { pid: null });
    // Owner alive with mismatched startMs + child pid reused -> reported & cleaned without killing stranger.
    fake.setProbe(605, "alive");
    fake.procFiles.set("/proc/605/stat", `605 (newowner) ${beforeStart} 99999 0 0`);
    fake.setProbe(3005, "alive");
    fake.procFiles.set("/proc/3005/stat", `3005 (stranger) ${beforeStart} 88888 0 0`);
    const reusedBoth = writeBgFixture(
      bgDir,
      "bg_a000000000000005",
      { ownerPid: 605, ownerStartMs: 1_700_000_000_000, childStartMs: 1_700_000_000_000 },
      { pid: "3005\n", log: "alpha\nbeta\n" },
    );
    const old = new Date(fake.os.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(reusedBoth.logPath, old, old);
    // Missing log -> reports missing-log message.
    const missingLog = writeBgFixture(bgDir, "bg_a000000000000006", { ownerPid: 603 }, { pid: null, log: null });
    // Notice returns false -> journal retained.
    const declinedNotice = writeBgFixture(bgDir, "bg_a000000000000007", { ownerPid: 603 }, { pid: null });
    // Notice throws -> journal retained.
    const throwingNotice = writeBgFixture(bgDir, "bg_a000000000000008", { ownerPid: 603 }, { pid: null });

    const seen: Array<{ id: string; lineCount: number; tail: string; error: string }> = [];
    await sup.reapBackground({
      onOrphan: (orphan) => {
        if (orphan.id === "bg_a000000000000007") return false;
        if (orphan.id === "bg_a000000000000008") throw new Error("disk full");
        seen.push({ id: orphan.id, lineCount: orphan.lineCount, tail: orphan.tail, error: orphan.error });
        return true;
      },
    });

    expect(fake.signals).toEqual([]);
    expect(existsSync(unknownOwner.journalPath)).toBe(true);
    expect(existsSync(liveOwnerNoStart.journalPath)).toBe(true);
    expect(existsSync(unknownChild.journalPath)).toBe(true);
    expect(existsSync(freshMissing.journalPath)).toBe(true);
    expect(existsSync(declinedNotice.journalPath)).toBe(true);
    expect(existsSync(throwingNotice.journalPath)).toBe(true);
    expect(existsSync(reusedBoth.journalPath)).toBe(false);
    expect(existsSync(missingLog.journalPath)).toBe(false);
    expect(seen).toEqual([
      {
        id: "bg_a000000000000005",
        lineCount: 2,
        tail: "alpha\nbeta",
        error: "the session that started it exited before the command finished",
      },
      {
        id: "bg_a000000000000006",
        lineCount: 0,
        tail: "",
        error: "the session that started it exited before the command finished; its output log is gone",
      },
    ]);
    // Reaped orphan's log was touched so the 7-day sweep preserves it.
    sup.sweepBackgroundLogs();
    expect(existsSync(reusedBoth.logPath)).toBe(true);
  });

  it("sweeps aged logs, removes corrupt journals, protects live/journaled logs, and survives unreadable entries", () => {
    const root = makeRoot();
    const sup = createProcessSupervisor({ stateRoot: root });
    const bgDir = sup.backgroundDir();
    mkdirSync(bgDir, { recursive: true });
    const oldDate = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);

    const aged = join(bgDir, "bg_00000000000000a1.log");
    const fresh = join(bgDir, "bg_00000000000000a2.log");
    const live = join(bgDir, "bg_00000000000000a3.log");
    const journaled = join(bgDir, "bg_00000000000000a4.log");
    const corruptJournal = join(bgDir, "bg_00000000000000a5.journal.json");
    const corruptLog = join(bgDir, "bg_00000000000000a5.log");
    const unrelated = join(bgDir, "other.log");
    const dangling = join(bgDir, "bg_00000000000000a6.log");
    const dirLog = join(bgDir, "bg_00000000000000a7.log");

    for (const file of [aged, fresh, live, journaled, corruptLog, unrelated]) writeFileSync(file, "x\n");
    writeFileSync(join(bgDir, "bg_00000000000000a4.journal.json"), JSON.stringify({ taskId: "bg_00000000000000a4", ownerPid: 1 }));
    writeFileSync(corruptJournal, "{ not json");
    for (const file of [aged, live, journaled, corruptLog, unrelated]) utimesSync(file, oldDate, oldDate);
    symlinkSync(join(bgDir, "missing-target"), dangling, process.platform === "win32" ? "junction" : undefined);
    mkdirSync(dirLog);
    writeFileSync(join(dirLog, "inside"), "x");
    utimesSync(dirLog, oldDate, oldDate);

    expect(() => sup.sweepBackgroundLogs({ liveOutputPaths: [live] })).not.toThrow();
    expect(existsSync(aged)).toBe(false);
    expect(existsSync(corruptJournal)).toBe(false);
    expect(existsSync(corruptLog)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(journaled)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(dirLog)).toBe(true);

    expect(describeOutputLog(live, 1)).toEqual({ lineCount: 1, tail: "x", missing: false });
    expect(describeOutputLog(aged, 50)).toEqual({ lineCount: 0, tail: "", missing: true });
  });
});

describe("subagent Process Journal and run-directory supervision", () => {
  it("writes and removes subagent journals with owner/child identity metadata", () => {
    const root = makeRoot();
    const fake = createFakeOs({ pid: 4100, now: 1_700_000_120_000, uptimeSeconds: 120 });
    const sup = createProcessSupervisor({ stateRoot: root, os: fake.os });

    const journal = sup.writeSubagentJournal("sub_abc123", 4200, join(root, "2026_sub_abc123.jsonl"));
    expect(journal).toBeDefined();
    expect(JSON.parse(readFileSync(journal!.journalPath, "utf8"))).toEqual({
      sessionId: "sub_abc123",
      sessionFile: join(root, "2026_sub_abc123.jsonl"),
      ownerPid: 4100,
      childPid: 4200,
      startedAt: 1_700_000_120_000,
      ownerStartMs: 1_700_000_000_000,
      childStartMs: 1_700_000_120_000,
    });

    sup.removeSubagentJournal(journal!);
    expect(existsSync(journal!.journalPath)).toBe(false);

    // Returns undefined when the journal directory cannot be created (file blocking the path).
    const blocked = join(root, "blocked");
    writeFileSync(blocked, "not a dir");
    const blockedSup = createProcessSupervisor({ subagentDir: blocked, os: fake.os });
    expect(blockedSup.writeSubagentJournal("sub_fail", 4201)).toBeUndefined();
  });

  it("retains subagent journals on unknown probes, cascades background tasks, respects pending kills, and handles PID reuse", async () => {
    const root = makeRoot();
    const fake = createFakeOs({ platform: "linux", now: 1_700_000_020_000 });
    const beforeStart = ["S", ...Array.from({ length: 18 }, () => "0")].join(" ");
    fake.procFiles.set("/proc/stat", "btime 1700000000\n");
    const sup = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const subDir = sup.subagentDir();
    const bgDir = sup.backgroundDir();
    mkdirSync(subDir, { recursive: true });
    mkdirSync(bgDir, { recursive: true });

    const writeSub = (name: string, payload: Record<string, unknown>) => {
      const path = join(subDir, name);
      writeFileSync(path, JSON.stringify(payload));
      return path;
    };

    // Invalid journals are ignored.
    const invalidJson = writeSub("sub_badjson.journal.json", {});
    writeFileSync(invalidJson, "{oops");
    const relativeSessionFile = writeSub("sub_relfile.journal.json", {
      sessionId: "sub_relfile",
      sessionFile: "relative_sub_relfile.jsonl",
      ownerPid: 700,
      childPid: 5001,
      startedAt: 1_700_000_000_000,
    });
    const wrongSessionFile = writeSub("sub_wrongfile.journal.json", {
      sessionId: "sub_wrongfile",
      sessionFile: join(root, "test_sub_other.jsonl"),
      ownerPid: 700,
      childPid: 5002,
      startedAt: 1_700_000_000_000,
    });

    // Owner unknown -> retained.
    fake.setProbe(701, "unknown");
    const unknownOwner = writeSub("sub_ownunk.journal.json", {
      sessionId: "sub_ownunk",
      ownerPid: 701,
      childPid: 5003,
      startedAt: 1_700_000_000_000,
    });

    // Child unknown -> retained.
    fake.setProbe(700, "dead");
    fake.setProbe(5004, "unknown");
    const unknownChild = writeSub("sub_chldunk.journal.json", {
      sessionId: "sub_chldunk",
      ownerPid: 700,
      childPid: 5004,
      startedAt: 1_700_000_000_000,
    });

    // Owner alive without ownerStartMs -> retained.
    fake.setProbe(702, "alive");
    const liveOwnerNoStart = writeSub("sub_liveowner.journal.json", {
      sessionId: "sub_liveowner",
      ownerPid: 702,
      childPid: 5005,
      startedAt: 1_700_000_000_000,
    });

    // Owner reused + child dead + background kill still pending -> journal retained!
    fake.setProbe(703, "alive");
    fake.procFiles.set("/proc/703/stat", `703 (newowner) ${beforeStart} 99999 0 0`);
    fake.setProbe(5006, "dead");
    fake.setProbe(6006, "unknown");
    const pendingBgSub = writeSub("sub_bgpend.journal.json", {
      sessionId: "sub_bgpend",
      ownerPid: 703,
      ownerStartMs: 1_700_000_000_000,
      childPid: 5006,
      childStartMs: 1_700_000_000_000,
      startedAt: 1_700_000_000_000,
    });
    const pendingBg = writeBgFixture(bgDir, "bg_b000000000000001", { ownerPid: 5006, ownerStartMs: 1_700_000_000_000 }, { pid: "6006\n" });

    // Child pid reused -> do not kill stranger, clean up subagent journal.
    fake.setProbe(5007, "alive");
    fake.procFiles.set("/proc/5007/stat", `5007 (stranger) ${beforeStart} 88888 0 0`);
    const reusedChild = writeSub("sub_chldreuse.journal.json", {
      sessionId: "sub_chldreuse",
      ownerPid: 700,
      childPid: 5007,
      childStartMs: 1_700_000_000_000,
      startedAt: 1_700_000_000_000,
    });

    // Real orphan with dead background task -> kills child, cleans bg metadata and subagent journal.
    fake.setProbe(5008, "alive");
    fake.setProbe(6008, "dead");
    fake.onSignal = (target, pid, sig) => {
      if (target === "group" && pid === 5008 && sig === "SIGKILL") {
        fake.setProbe(pid, "dead");
      }
    };
    const reaped = writeSub("sub_realorphan.journal.json", {
      sessionId: "sub_realorphan",
      ownerPid: 700,
      childPid: 5008,
      startedAt: 1_700_000_000_000,
    });
    const deadBg = writeBgFixture(bgDir, "bg_b000000000000002", { ownerPid: 5008 }, { pid: "6008\n" });

    await sup.reapSubagents();

    expect(fake.signals).toEqual([{ target: "group", pid: 5008, sig: "SIGKILL" }]);
    expect(existsSync(invalidJson)).toBe(true);
    expect(existsSync(relativeSessionFile)).toBe(true);
    expect(existsSync(wrongSessionFile)).toBe(true);
    expect(existsSync(unknownOwner)).toBe(true);
    expect(existsSync(unknownChild)).toBe(true);
    expect(existsSync(liveOwnerNoStart)).toBe(true);
    expect(existsSync(pendingBgSub)).toBe(true);
    expect(existsSync(pendingBg.journalPath)).toBe(true);
    expect(existsSync(reusedChild)).toBe(false);
    expect(existsSync(reaped)).toBe(false);
    expect(existsSync(deadBg.journalPath)).toBe(false);

    // Once background probe resolves to dead, next pass finishes cascading and deletes the journal.
    fake.setProbe(6006, "dead");
    await sup.reapSubagents();
    expect(existsSync(pendingBg.journalPath)).toBe(false);
    expect(existsSync(pendingBgSub)).toBe(false);
  });

  it("finalizes run-<pid>-* directories only for dead owners, caches finalized dirs, and removes aged ones", async () => {
    const root = makeRoot();
    const fake = createFakeOs({ platform: "linux", now: 1_700_000_020_000 });
    const sup = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const subDir = sup.subagentDir();
    mkdirSync(subDir, { recursive: true });

    const deadRun = join(subDir, "run-801-ABC123");
    const unknownRun = join(subDir, "run-802-DEF456");
    const aliveRun = join(subDir, "run-803-GHI789");
    const agedRun = join(subDir, "run-804-JKL012");
    for (const dir of [deadRun, unknownRun, aliveRun, agedRun]) mkdirSync(dir);
    const oldDate = new Date(fake.os.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(agedRun, oldDate, oldDate);
    fake.setProbe(801, "dead");
    fake.setProbe(802, "unknown");
    fake.setProbe(803, "alive");
    fake.setProbe(804, "dead");

    const finalized: string[] = [];
    const onFinalizeRunDir = (runDir: string) => {
      finalized.push(runDir);
    };

    await sup.reapSubagents({ onFinalizeRunDir });
    await sup.reapSubagents({ onFinalizeRunDir });

    expect(finalized).toEqual([deadRun, agedRun]);
    expect(existsSync(deadRun)).toBe(true);
    expect(existsSync(unknownRun)).toBe(true);
    expect(existsSync(aliveRun)).toBe(true);
    expect(existsSync(agedRun)).toBe(false);
  });

  it("does not let an earlier call without onFinalizeRunDir suppress a later one or leak finalizedRunDirs across supervisors", async () => {
    const root = makeRoot();
    const fake = createFakeOs({ platform: "linux", now: 1_700_000_020_000 });
    const supA = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const supB = createProcessSupervisor({ stateRoot: root, os: fake.os });
    const subDir = supA.subagentDir();
    mkdirSync(subDir, { recursive: true });

    const deadRun = join(subDir, "run-811-ABC123");
    mkdirSync(deadRun);
    fake.setProbe(811, "dead");

    const finalizedA: string[] = [];
    const finalizedB: string[] = [];

    // First call omits onFinalizeRunDir; must not mark the dir finalized.
    await supA.reapSubagents();
    await supA.reapSubagents({ onFinalizeRunDir: (dir) => finalizedA.push(dir) });
    // Subsequent call on the same supervisor stays deduplicated.
    await supA.reapSubagents({ onFinalizeRunDir: (dir) => finalizedA.push(dir) });
    // A second isolated supervisor has its own finalizedRunDirs cache.
    await supB.reapSubagents({ onFinalizeRunDir: (dir) => finalizedB.push(dir) });

    expect(finalizedA).toEqual([deadRun]);
    expect(finalizedB).toEqual([deadRun]);
  });
});

describe("terminateTree escalation", () => {
  it("falls back to onFallback and reports errors when Windows taskkill fails", async () => {
    const fake = createFakeOs({ platform: "win32" });
    fake.onExecFile = async () => {
      throw new Error("exit 1");
    };
    const sup = createProcessSupervisor({ os: fake.os });

    let leaderDead = false;
    const errors: string[] = [];
    const fallback = vi.fn(() => false);
    const handle = sup.terminateTree(1234, {
      isLeaderDead: () => leaderDead,
      onFallback: fallback,
      onFallbackError: (reason) => errors.push(reason),
    });

    await vi.waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    expect(fake.execCalls).toEqual([
      { file: expect.stringMatching(/taskkill\.exe$/i), args: ["/PID", "1234", "/T", "/F"] },
    ]);
    expect(errors[0]).toContain("taskkill: exit 1");

    // Once the leader is already dead, further termination calls are skipped.
    leaderDead = true;
    handle.forceKillNow();
    expect(fake.execCalls).toHaveLength(1);
    handle.cancel();
  });

  it("reports thrown fallback errors when POSIX group signalling fails", () => {
    const fake = createFakeOs({ platform: "linux" });
    fake.onSignal = () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    const sup = createProcessSupervisor({ os: fake.os });
    const errors: string[] = [];

    const handle = sup.terminateTree(5678, {
      graceMs: 1500,
      isLeaderDead: () => false,
      onFallback: () => {
        throw new Error("fallback boom");
      },
      onFallbackError: (reason) => errors.push(reason),
    });
    handle.cancel();

    expect(errors[0]).toContain("process.kill(-pid, SIGTERM)");
    expect(errors[0]).toContain("fallback boom");
  });

  it("escalates POSIX SIGTERM to repeated SIGKILL while the group survives and stops on cancel or death", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeOs({ platform: "linux" });
      fake.setGroupProbe(9999, "alive");
      const sup = createProcessSupervisor({ os: fake.os });

      const handle = sup.terminateTree(9999, {
        graceMs: 1500,
        isLeaderDead: () => true,
        shouldEscalate: () => true,
      });

      expect(fake.signals).toEqual([{ target: "group", pid: 9999, sig: "SIGTERM" }]);

      // Leader is already dead, but group survives -> escalates to SIGKILL.
      await vi.advanceTimersByTimeAsync(1500);
      expect(fake.signals).toEqual([
        { target: "group", pid: 9999, sig: "SIGTERM" },
        { target: "group", pid: 9999, sig: "SIGKILL" },
      ]);

      // Group still survives -> re-issues SIGKILL.
      await vi.advanceTimersByTimeAsync(1500);
      expect(fake.signals).toHaveLength(3);
      expect(fake.signals[2]).toEqual({ target: "group", pid: 9999, sig: "SIGKILL" });

      // Once group dies, no further signals fire.
      fake.setGroupProbe(9999, "dead");
      await vi.advanceTimersByTimeAsync(3000);
      expect(fake.signals).toHaveLength(3);

      handle.forceKillNow();
      expect(fake.signals).toHaveLength(4);
      expect(fake.signals[3]).toEqual({ target: "group", pid: 9999, sig: "SIGKILL" });
      handle.cancel();
    } finally {
      vi.useRealTimers();
    }
  });
});
