import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitSync, makeRepo } from "./test-helpers/git-repo.js";
import type { BackgroundWorkItem } from "../shared/background-work.js";
import type { ProgressDetails, RpcRunRequest, RpcRunResult } from "./rpc-runner.js";
import {
  createTaskCoordinator,
  type SubagentTaskRecord,
} from "./task-coordinator.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeSessionDir(cwd: string): string {
  return `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function writeSessionTranscript(agentDir: string, transcriptCwd: string, sessionId: string, stamp = "2026-12-20T00-00-00-000Z"): string {
  const dir = join(agentDir, "sessions", encodeSessionDir(transcriptCwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${stamp}_${sessionId}.jsonl`);
  writeFileSync(file, "{}\n");
  return file;
}

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(renameSync).mockReset();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeProgress(request: RpcRunRequest, failed = false): ProgressDetails {
  return {
    kind: "subagent-progress",
    agent: request.agent,
    startedAt: 1,
    updatedAt: 2,
    final: true,
    run: {
      id: request.runId,
      agent: request.agent,
      prompt: request.prompt,
      sessionId: request.sessionId,
      cwd: request.config.cwd ?? request.cwd,
      agentDir: request.agentDir,
      status: failed ? "failed" : "succeeded",
      finalText: "",
      textTail: "",
      thinkingTail: "",
      stderrTail: "",
      tools: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ctxTokens: 0, turns: 0 },
    },
  };
}

function makeCoordinator(overrides?: {
  agentDir?: string;
  orphanDir?: string;
  worktreeRoot?: string;
  run?: (request: RpcRunRequest) => Promise<RpcRunResult>;
  getRunningBackgroundWork?: (sessionId: string) => BackgroundWorkItem[];
}) {
  const agentDir = overrides?.agentDir ?? makeTempDir("subagent-coord-agent-");
  const orphanDir = overrides?.orphanDir ?? makeTempDir("subagent-coord-orphan-");
  const worktreeRoot = overrides?.worktreeRoot ?? makeTempDir("subagent-coord-wt-");
  const tasks = new Map<string, SubagentTaskRecord>();
  const calls: RpcRunRequest[] = [];
  const coordinator = createTaskCoordinator({
    tasks,
    sharedCallbacks: false,
    agentDir,
    orphanDir,
    worktreeRoot,
    getRunningBackgroundWork: overrides?.getRunningBackgroundWork,
    rpcRunner: {
      run: async (request) => {
        calls.push(request);
        if (overrides?.run) return overrides.run(request);
        return { output: "fake ok", failed: false, progress: makeProgress(request) };
      },
    },
  });
  return { agentDir, orphanDir, worktreeRoot, tasks, calls, coordinator };
}

describe("task-coordinator canonical metadata projection", () => {
  it("resolves sessionFile, role, description, revivedFrom, and status identically across all projections including fast-settling and symlinked transcriptCwd", () => {
    const { agentDir, orphanDir, coordinator } = makeCoordinator();
    const realTranscriptDir = makeTempDir("subagent-real-cwd-");
    const linkParent = makeTempDir("subagent-link-parent-");
    const linkedTranscriptCwd = join(linkParent, "linked-worktree");
    symlinkSync(realTranscriptDir, linkedTranscriptCwd, process.platform === "win32" ? "junction" : "dir");
    const activeCwd = makeTempDir("subagent-active-cwd-");
    const runDir = mkdtempSync(join(orphanDir, `run-${process.pid}-`));
    tempDirs.push(runDir);

    const sessionId = "sub_canonchild01";
    const expectedLog = writeSessionTranscript(agentDir, realTranscriptDir, sessionId);

    // Fast-settling continued task: no progress.run at all, active cwd != transcriptCwd, and transcriptCwd is a symlink.
    const fastTask: SubagentTaskRecord = {
      id: "sub_canontask01",
      sessionId,
      cwd: activeCwd,
      transcriptCwd: linkedTranscriptCwd,
      parentSessionId: "parent-canon",
      description: "Continue audit",
      agent: "explore",
      status: "succeeded",
      output: "all done",
      startedAt: 1000,
      finishedAt: 2000,
      revivedFrom: "sub_prior01",
      controller: new AbortController(),
      notifyOnExit: true,
      asyncRun: { dir: runDir, settled: true },
    };

    const projected = coordinator.projectMetadata(fastTask);
    expect(projected).toEqual({
      id: "sub_canontask01",
      status: "succeeded",
      agent: "explore",
      description: "Continue audit",
      revivedFrom: "sub_prior01",
      sessionId,
      cwd: activeCwd,
      sessionFile: expectedLog,
    });

    const msgDetails = coordinator.toMessageDetails(fastTask);
    expect(msgDetails).toMatchObject(projected);
    expect(msgDetails).not.toHaveProperty("controller");
    expect(msgDetails).not.toHaveProperty("progress");
    expect(() => structuredClone(msgDetails)).not.toThrow();

    expect(coordinator.toSummaryDetails(fastTask)).toEqual(projected);

    const statusText = coordinator.formatTaskStatus(fastTask, 2000);
    expect(statusText).toContain("[sub_canontask01] explore · succeeded · 1s");
    expect(statusText).toContain(`session log: ${expectedLog}`);

    const exitText = coordinator.formatExitMessage(fastTask);
    expect(exitText).toContain(`sessionID="${sessionId}"`);
    expect(exitText).toContain(`state="completed"`);
    expect(exitText).toContain(`- explore: ${expectedLog}`);

    expect(coordinator.asyncRunPointer(fastTask)).toBe(
      `Retention-managed async directory: ${runDir}\nSession file: ${expectedLog}\n`,
    );

    expect(coordinator.publishAsyncRunStatus(fastTask)).toBe(true);
    expect(JSON.parse(readFileSync(join(runDir, "status.json"), "utf8"))).toMatchObject({
      state: "complete",
      revivedFrom: "sub_prior01",
      steps: [{ agent: "explore", sessionFile: expectedLog }],
    });
  });

  it("omits session pointer keys when neither progress.run nor task fields provide them", () => {
    const { coordinator } = makeCoordinator();
    const emptyTask: SubagentTaskRecord = {
      id: "sub_empty01",
      parentSessionId: "parent-empty",
      description: "No session",
      status: "failed",
      output: "boom",
      startedAt: 1,
      finishedAt: 2,
      controller: new AbortController(),
      notifyOnExit: true,
    };

    const msg = coordinator.toMessageDetails(emptyTask);
    expect(msg).not.toHaveProperty("sessionId");
    expect(msg).not.toHaveProperty("cwd");
    expect(msg).not.toHaveProperty("sessionFile");
    expect(coordinator.toSummaryDetails(emptyTask)).toEqual({
      id: "sub_empty01",
      status: "failed",
      description: "No session",
    });
  });

  it("includes injected background work in exit messages and handles legacy parameter refusals", async () => {
    const { coordinator } = makeCoordinator({
      getRunningBackgroundWork: () => [{ kind: "shell", id: "bg_1", label: "npm run dev" }],
    });
    const record: SubagentTaskRecord = {
      id: "sub_bgref01",
      sessionId: "sub_bgchild01",
      parentSessionId: "parent-bg",
      description: "Check work",
      agent: "explore",
      status: "succeeded",
      output: "ok",
      startedAt: 1,
      finishedAt: 2,
      controller: new AbortController(),
      notifyOnExit: true,
    };
    expect(coordinator.formatExitMessage(record)).toContain("- shell (bg_1): npm run dev");

    await expect(
      coordinator.launch({
        cwd: makeTempDir("subagent-unknown-param-"),
        parentSessionId: "parent-refuse",
        hasExplicitSessionId: true,
        projectTrusted: false,
        codemodeActive: false,
        input: { task: "x", agent: "explore", description: "x", resume: "sub_old" } as never,
      }),
    ).rejects.toThrow(/Continuation Message with subagent_steer/);

    await expect(
      coordinator.launch({
        cwd: makeTempDir("subagent-unknown-param2-"),
        parentSessionId: "parent-refuse",
        hasExplicitSessionId: true,
        projectTrusted: false,
        codemodeActive: false,
        input: { task: "x", agent: "explore", description: "x", worktree: true } as never,
      }),
    ).rejects.toThrow(/isolation: "worktree"/);
  });
});

describe("task-coordinator leases, run directories, and Windows-lock retries", () => {
  it("manages session leases, private continuation.json, and terminal status.json without parentSessionId leaks", async () => {
    const cwd = makeTempDir("subagent-launch-cwd-");
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "agents", "explore.md"), "---\ntools: read\nmaxTurns: 2\n---\n");
    let releaseRun!: () => void;
    const { agentDir, calls, coordinator } = makeCoordinator({
      run: async (request) => {
        writeSessionTranscript(agentDir, cwd, request.sessionId);
        await new Promise<void>((res) => {
          releaseRun = res;
        });
        return {
          output: "partial result",
          failed: true,
          limit: { reason: "max_turns", text: "reached 2 turns" },
          progress: makeProgress(request, true),
        };
      },
    });

    const launched = await coordinator.launch({
      cwd,
      parentSessionId: "parent-lease",
      hasExplicitSessionId: true,
      projectTrusted: true,
      codemodeActive: false,
      input: {
        task: "Inspect code",
        agent: "explore",
        description: "Inspect code",
      },
    });
    const details = launched.details as { id: string; sessionId: string; asyncDir: string };
    expect(basename(details.asyncDir)).toMatch(/^run-\d+-[A-Za-z0-9]{6}$/);
    expect(calls).toHaveLength(1);

    const ownerFile = join(agentDir, "subagent-sessions", `${details.sessionId}.json`);
    const lockFile = join(agentDir, "subagent-sessions", `${details.sessionId}.lock`);
    expect(JSON.parse(readFileSync(ownerFile, "utf8"))).toEqual({
      parentSessionId: "parent-lease",
      cwd: resolve(cwd),
    });
    expect(existsSync(lockFile)).toBe(true);

    const liveStatus = JSON.parse(readFileSync(join(details.asyncDir, "status.json"), "utf8"));
    expect(liveStatus).toMatchObject({ state: "running", pid: process.pid });
    expect(liveStatus).not.toHaveProperty("parentSessionId");

    const sidecar = JSON.parse(readFileSync(join(details.asyncDir, "continuation.json"), "utf8"));
    expect(sidecar).toMatchObject({
      taskId: details.id,
      agentDir,
      parentSessionId: "parent-lease",
      sessionId: details.sessionId,
      cwd: resolve(cwd),
    });
    expect(sidecar).not.toHaveProperty("tools");
    expect(sidecar).not.toHaveProperty("budget");

    // Rejects a concurrent launch while the lock is held.
    await expect(
      coordinator.launch({
        cwd,
        parentSessionId: "parent-lease",
        hasExplicitSessionId: true,
        projectTrusted: false,
        codemodeActive: false,
        input: {
          task: "Duplicate",
          agent: "explore",
          description: "Duplicate",
          continueSession: details.sessionId,
        },
      }),
    ).rejects.toThrow(/in use/);

    // Rejects continuation without an explicit parent session id.
    await expect(
      coordinator.launch({
        cwd,
        parentSessionId: "default",
        hasExplicitSessionId: false,
        projectTrusted: false,
        codemodeActive: false,
        input: {
          task: "Unverified",
          agent: "explore",
          description: "Unverified",
          continueSession: details.sessionId,
        },
      }),
    ).rejects.toThrow(/without a parent session id/);

    releaseRun();
    await coordinator.manager.get(details.id)!.done;

    expect(existsSync(lockFile)).toBe(false);
    const finalStatus = JSON.parse(readFileSync(join(details.asyncDir, "status.json"), "utf8"));
    expect(finalStatus).toMatchObject({
      state: "failed",
      partial: true,
      limitReason: "max_turns",
      turnBudgetExceeded: true,
    });
    expect(finalStatus.steps[0]?.sessionFile).toMatch(new RegExp(`_${details.sessionId}\\.jsonl$`));
    expect(finalStatus).not.toHaveProperty("parentSessionId");
  });

  it("retries transient Windows sharing violations (EBUSY/EPERM/EACCES) on terminal status.json and warns after exhausting retries", async () => {
    vi.useFakeTimers();
    const { orphanDir, coordinator } = makeCoordinator();
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const runDir = mkdtempSync(join(orphanDir, `run-${process.pid}-`));
    tempDirs.push(runDir);

    const record: SubagentTaskRecord = {
      id: "sub_winretry01",
      parentSessionId: "parent-retry",
      description: "Retry status",
      agent: "explore",
      status: "succeeded",
      output: "done",
      startedAt: 1,
      finishedAt: 2,
      controller: new AbortController(),
      notifyOnExit: false,
      asyncRun: { dir: runDir, settled: true },
    };

    const codes = ["EBUSY", "EPERM", "EACCES"];
    let attempts = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === join(runDir, "status.json") && attempts < codes.length) {
        const code = codes[attempts++]!;
        throw Object.assign(new Error(`locked ${code}`), { code });
      }
      actualFs.renameSync(from, to);
    });

    expect(coordinator.publishAsyncRunStatus(record)).toBe(false);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(JSON.parse(readFileSync(join(runDir, "status.json"), "utf8")).state).toBe("complete");

    // Exhaust all 5 retries on a second task and verify console.warn is emitted.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exhaustedDir = mkdtempSync(join(orphanDir, `run-${process.pid}-`));
    tempDirs.push(exhaustedDir);
    const exhausted: SubagentTaskRecord = {
      ...record,
      id: "sub_winretry02",
      asyncRun: { dir: exhaustedDir, settled: true },
    };
    let exhaustedCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === join(exhaustedDir, "status.json")) {
        exhaustedCalls++;
        throw Object.assign(new Error("still locked"), { code: "EBUSY" });
      }
      actualFs.renameSync(from, to);
    });

    try {
      coordinator.publishAsyncRunStatus(exhausted);
      await vi.advanceTimersByTimeAsync(50 + 100 + 200 + 400 + 800);
      expect(exhaustedCalls).toBe(6);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Could not publish final status for sub_winretry02"),
        expect.any(Error),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("task-coordinator steer, continuation, and interrupted rehydration", () => {
  it("routes steerOrContinue to running tasks as a Steer Message and to settled tasks as a Continuation Message", async () => {
    const cwd = makeTempDir("subagent-steer-cwd-");
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "agents", "explore.md"), "---\ntools: read\nmaxTurns: 4\n---\n");
    let releaseFirst!: () => void;
    const steered: string[] = [];
    const { agentDir, calls, coordinator } = makeCoordinator({
      run: async (request) => {
        if (calls.length === 1) {
          writeSessionTranscript(agentDir, cwd, request.sessionId);
          request.onControl?.({
            steer: async (msg) => {
              steered.push(msg);
              return "delivered";
            },
          });
          await new Promise<void>((res) => {
            releaseFirst = res;
          });
        }
        return { output: `run-${calls.length}`, failed: false, progress: makeProgress(request) };
      },
    });

    const baseOpts = {
      cwd,
      parentSessionId: "parent-sc",
      hasExplicitSessionId: true,
      projectTrusted: true,
      codemodeActive: false,
    };

    expect(await coordinator.steerOrContinue("sub_missing", "hi", baseOpts)).toEqual({
      kind: "not_found",
    });

    const launched = await coordinator.launch({
      ...baseOpts,
      input: { task: "First", agent: "explore", description: "Work" },
    });
    const firstId = (launched.details as { id: string }).id;
    const childSessionId = (launched.details as { sessionId: string }).sessionId;

    expect(await coordinator.steerOrContinue(firstId, "   ", baseOpts)).toMatchObject({
      kind: "empty_message",
    });

    const steerRes = await coordinator.steerOrContinue(firstId, "Focus on auth", baseOpts);
    expect(steerRes).toMatchObject({
      kind: "steered",
      disposition: "delivered",
      receipt: `Delivered steering to ${firstId}.`,
      details: { id: firstId, steerDisposition: "delivered" },
    });
    expect(steered[0]).toContain("Focus on auth");

    releaseFirst();
    await coordinator.manager.get(firstId)!.done;

    const contRes = await coordinator.steerOrContinue(firstId, "Continue auth", baseOpts);
    expect(contRes.kind).toBe("continued");
    if (contRes.kind !== "continued") return;
    expect(contRes.details).toMatchObject({
      revivedFrom: firstId,
      sessionId: childSessionId,
    });
    const second = coordinator.manager.get(contRes.continuedId)!;
    await second.done;
    expect(calls).toHaveLength(2);
    expect(calls[1]!.config.tools).toEqual(["read"]);
    expect(calls[1]!.config.maxTurns).toBe(4);
    expect(calls[1]!.config.continueSessionFile).toMatch(new RegExp(`_${childSessionId}\\.jsonl$`));
  });

  it("rehydrates only matching interrupted runs owned by the parent and agentDir", async () => {
    const cwd = makeTempDir("subagent-rehydrate-cwd-");
    const { agentDir, orphanDir, coordinator } = makeCoordinator();
    const childSessionId = "sub_rehydchild01";
    const taskId = "sub_rehydtask01";
    writeSessionTranscript(agentDir, cwd, childSessionId);
    mkdirSync(join(agentDir, "subagent-sessions"), { recursive: true });
    writeFileSync(
      join(agentDir, "subagent-sessions", `${childSessionId}.json`),
      JSON.stringify({ parentSessionId: "parent-rh", cwd: resolve(cwd) }),
    );

    const runDir = mkdtempSync(join(orphanDir, "run-999999-"));
    tempDirs.push(runDir);
    writeFileSync(join(runDir, "status.json"), JSON.stringify({ state: "running" }));
    writeFileSync(
      join(runDir, "continuation.json"),
      JSON.stringify({
        taskId,
        agentDir,
        parentSessionId: "parent-rh",
        sessionId: childSessionId,
        cwd: resolve(cwd),
        description: "Interrupted job",
        agent: "explore",
        budget: { maxTurns: 3 },
      }),
    );

    // Still marked running -> refused.
    expect(coordinator.findSessionTask(taskId, "parent-rh")).toBeUndefined();

    // Finalize directly via recovery helper (dead owner).
    writeFileSync(
      join(orphanDir, `sub_${childSessionId}.journal.json`),
      JSON.stringify({ sessionId: childSessionId, ownerPid: 999999, childPid: 999998, startedAt: 1 }),
    );
    writeFileSync(
      join(runDir, "status.json"),
      JSON.stringify({ state: "failed", partial: true, limitReason: "interrupted", endedAt: 5000 }),
    );

    // Wrong parent or wrong agentDir -> refused.
    expect(coordinator.findSessionTask(taskId, "other-parent")).toBeUndefined();
    const otherAgentCoord = makeCoordinator({ orphanDir });
    expect(otherAgentCoord.coordinator.findSessionTask(taskId, "parent-rh")).toBeUndefined();

    const rehydrated = coordinator.findSessionTask(taskId, "parent-rh");
    expect(rehydrated).toMatchObject({
      id: taskId,
      sessionId: childSessionId,
      status: "failed",
      limitReason: "interrupted",
      partial: true,
    });
    expect(rehydrated).not.toHaveProperty("budget");
    expect(rehydrated).not.toHaveProperty("tools");
    expect(coordinator.listInterruptedTasks("parent-rh").map((t) => t.id)).toEqual([taskId]);
  });
});

describe("task-coordinator Isolated Worktree coherence", () => {
  it("creates worktrees in worktreeRoot, allows continuation after clean settlement preserving transcriptCwd, and refuses continuation when work is on a branch or unsettled", async () => {
    const repo = makeRepo();
    tempDirs.push(repo);
    const worktreeRoot = makeTempDir("subagent-coord-wt-root-");
    let mode: "clean" | "branch" = "clean";
    const { agentDir, calls, coordinator } = makeCoordinator({
      worktreeRoot,
      run: async (request) => {
        const runCwd = request.config.cwd ?? request.cwd;
        writeSessionTranscript(agentDir, runCwd, request.sessionId);
        if (mode === "branch") {
          writeFileSync(join(runCwd, "feature.txt"), "new work\n");
        }
        return {
          output: `ran-${mode}`,
          failed: mode === "branch",
          limit: mode === "branch" ? { reason: "max_turns", text: "limit hit" } : undefined,
          progress: makeProgress(request, mode === "branch"),
        };
      },
    });
    const baseOpts = {
      cwd: repo,
      parentSessionId: "parent-wt",
      hasExplicitSessionId: true,
      projectTrusted: false,
      codemodeActive: false,
    };

    // 1. Clean isolated run -> removed worktree, continuation runs in repoCwd and resolves transcript from transcriptCwd.
    const cleanLaunch = await coordinator.launch({
      ...baseOpts,
      input: { task: "Read repo", agent: "explore", description: "Clean wt", isolation: "worktree" },
    });
    const cleanId = (cleanLaunch.details as { id: string }).id;
    const cleanRecord = coordinator.manager.get(cleanId)!;
    const cleanWorktreePath = cleanRecord.worktree!.worktreePath;
    expect(dirname(cleanWorktreePath)).toBe(worktreeRoot);
    expect(calls[0]!.prompt).toContain("isolated git worktree");
    await cleanRecord.done;
    expect(cleanRecord.worktree).toMatchObject({ settled: true, result: { kind: "clean" } });
    expect(existsSync(cleanWorktreePath)).toBe(false);

    const cont = await coordinator.steerOrContinue(cleanId, "Keep going", baseOpts);
    expect(cont.kind).toBe("continued");
    if (cont.kind !== "continued") return;
    const contRecord = coordinator.manager.get(cont.continuedId)!;
    await contRecord.done;
    expect(contRecord.cwd).toBe(repo);
    expect(contRecord.transcriptCwd).toBe(cleanWorktreePath);
    expect(coordinator.toSummaryDetails(contRecord).sessionFile).toMatch(new RegExp(`_${cleanRecord.sessionId}\\.jsonl$`));

    // 2. Branch-settled limited isolated run -> refuses continuation and omits subagent_steer hint.
    mode = "branch";
    const branchLaunch = await coordinator.launch({
      ...baseOpts,
      input: { task: "Write feature", agent: "general", description: "Branch wt", isolation: "worktree" },
    });
    const branchId = (branchLaunch.details as { id: string }).id;
    const branchRecord = coordinator.manager.get(branchId)!;
    await branchRecord.done;
    expect(branchRecord.output).toContain(`pi-agent-${branchId}`);
    expect(coordinator.formatTaskStatus(branchRecord)).toContain(`branch pi-agent-${branchId}`);
    expect(coordinator.formatTaskStatus(branchRecord)).not.toContain("subagent_steer");
    await expect(coordinator.steerOrContinue(branchId, "Try again", baseOpts)).rejects.toThrow(
      new RegExp(`pi-agent-${branchId}`),
    );

    // 3. Discards unused worktree when session lease fails.
    const leasedId = "sub_leaseblocked01";
    mkdirSync(join(agentDir, "subagent-sessions"), { recursive: true });
    writeFileSync(join(agentDir, "subagent-sessions", `${leasedId}.lock`), "held");
    await expect(
      coordinator.launch({
        ...baseOpts,
        input: {
          task: "Blocked",
          agent: "explore",
          description: "Blocked wt",
          isolation: "worktree",
          continueSession: leasedId,
        },
      }),
    ).rejects.toThrow(/in use|crash lock/);
    expect(await coordinator.sweepWorktrees()).toEqual([]);

    // 4. Prune tracked repos clears stale admin entries cleanly.
    const extraWt = join(worktreeRoot, "extra-gone");
    gitSync(repo, "worktree", "add", "--detach", extraWt, "HEAD");
    rmSync(extraWt, { recursive: true, force: true });
    await coordinator.pruneWorktrees();
    expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("extra-gone");
  });

  it("refuses continuation for unsettled and vanished worktrees", async () => {
    const { coordinator } = makeCoordinator();
    const unsettled: SubagentTaskRecord = {
      id: "sub_wt_unsettled",
      sessionId: "sub_wt_c1",
      parentSessionId: "p",
      description: "Unsettled",
      agent: "explore",
      status: "failed",
      output: "",
      startedAt: 1,
      controller: new AbortController(),
      notifyOnExit: false,
      worktree: { settled: false, repoCwd: "/repo", worktreePath: "/wt/u" },
    };
    const vanished: SubagentTaskRecord = {
      ...unsettled,
      id: "sub_wt_vanished",
      worktree: { settled: true, repoCwd: "/repo", worktreePath: "/wt/v", result: { kind: "vanished", path: "/wt/v" } },
    };
    const opts = { cwd: "/repo", parentSessionId: "p", hasExplicitSessionId: true, projectTrusted: false, codemodeActive: false };
    await expect(coordinator.continueTask(unsettled, "go", opts)).rejects.toThrow(/never settled/);
    await expect(coordinator.continueTask(vanished, "go", opts)).rejects.toThrow(/already gone/);
  });

  it("isolates tracked worktree repos per coordinator so pruning one does not clear another", async () => {
    const repoA = makeRepo();
    const repoB = makeRepo();
    tempDirs.push(repoA, repoB);
    const worktreeRoot = makeTempDir("tc-wt-iso-");
    const setup = () => {
      let agentDirRef = "";
      const created = makeCoordinator({
        worktreeRoot,
        run: async (request) => {
          const runCwd = request.config.cwd ?? request.cwd;
          writeSessionTranscript(agentDirRef, runCwd, request.sessionId);
          return { output: "ok", failed: false, progress: makeProgress(request, false) };
        },
      });
      agentDirRef = created.agentDir;
      return created;
    };
    const a = setup();
    const b = setup();

    const launchA = await a.coordinator.launch({
      cwd: repoA,
      parentSessionId: "parent-a",
      hasExplicitSessionId: true,
      projectTrusted: false,
      codemodeActive: false,
      input: { task: "Read A", agent: "explore", description: "Repo A", isolation: "worktree" },
    });
    const launchB = await b.coordinator.launch({
      cwd: repoB,
      parentSessionId: "parent-b",
      hasExplicitSessionId: true,
      projectTrusted: false,
      codemodeActive: false,
      input: { task: "Read B", agent: "explore", description: "Repo B", isolation: "worktree" },
    });
    await a.coordinator.manager.get((launchA.details as { id: string }).id)!.done;
    await b.coordinator.manager.get((launchB.details as { id: string }).id)!.done;

    const staleA = join(worktreeRoot, "stale-a");
    const staleB = join(worktreeRoot, "stale-b");
    gitSync(repoA, "worktree", "add", "--detach", staleA, "HEAD");
    gitSync(repoB, "worktree", "add", "--detach", staleB, "HEAD");
    rmSync(staleA, { recursive: true, force: true });
    rmSync(staleB, { recursive: true, force: true });

    await a.coordinator.pruneWorktrees();

    expect(gitSync(repoA, "worktree", "list", "--porcelain")).not.toContain("stale-a");
    expect(gitSync(repoB, "worktree", "list", "--porcelain")).toContain("stale-b");

    await b.coordinator.pruneWorktrees();
    expect(gitSync(repoB, "worktree", "list", "--porcelain")).not.toContain("stale-b");
  });
});
