import { describe, expect, it } from "vitest";
import { createLoopExtension } from "./loop.js";
import { createFakePiHarness, type FakePiHarnessOptions } from "./test-helpers.js";

function mountLoop(
  options: FakePiHarnessOptions = {},
  overrides: { isSubagentChild?: boolean } = {},
) {
  const harness = createFakePiHarness(options);
  createLoopExtension({
    isSubagentChild: overrides.isSubagentChild ?? false,
    clock: harness.clock,
    setInterval: harness.setInterval,
    clearInterval: harness.clearInterval,
  })(harness.api);
  return harness;
}

describe("loop extension registration, child isolation, unknown keys, and print/json guards", () => {
  it("registers cron_create, cron_list, cron_delete, schedule_wakeup and /loop in a normal session", () => {
    const harness = mountLoop();

    expect([...harness.tools.keys()].sort()).toEqual([
      "cron_create",
      "cron_delete",
      "cron_list",
      "schedule_wakeup",
    ]);
    expect([...harness.commands.keys()]).toEqual(["loop"]);
  });

  it("registers nothing in a subagent child session", () => {
    const harness = mountLoop({}, { isSubagentChild: true });

    expect([...harness.tools.keys()]).toEqual([]);
    expect([...harness.commands.keys()]).toEqual([]);
    expect([...harness.handlers.keys()]).toEqual([]);
  });

  it("declares additionalProperties: false on all tool schemas and rejects unknown keys", async () => {
    const harness = mountLoop();

    for (const name of ["cron_create", "cron_list", "cron_delete", "schedule_wakeup"]) {
      const tool = harness.tools.get(name)!;
      expect((tool.parameters as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    }

    await expect(
      harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "hi", extra: 1 }),
    ).rejects.toThrow(/unknown/i);
    await expect(harness.executeTool("cron_list", { extra: 1 })).rejects.toThrow(/unknown/i);
    await expect(harness.executeTool("cron_delete", { id: "abc12345", extra: 1 })).rejects.toThrow(
      /unknown/i,
    );
    await expect(
      harness.executeTool("schedule_wakeup", { stop: true, extra: 1 }),
    ).rejects.toThrow(/unknown/i);
  });

  it("rejects creating loops or wakeups in short-lived print and json modes without starting timers", async () => {
    for (const mode of ["print", "json"] as const) {
      const harness = mountLoop({ mode, hasUI: false });

      await harness.runCommand("loop", "5m check deploy");
      expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
      expect(harness.activeTimerCount).toBe(0);

      await expect(
        harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "check" }),
      ).rejects.toThrow(/interactive|rpc|session/i);
      await expect(
        harness.executeTool("schedule_wakeup", {
          delaySeconds: 120,
          reason: "wait",
          prompt: "check",
        }),
      ).rejects.toThrow(/interactive|rpc|session/i);
      expect(harness.activeTimerCount).toBe(0);
    }
  });

  it("works in resident rpc mode and deduplicates unchanged status updates across 1s ticks", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ mode: "rpc", hasUI: true, startTimeMs: startMs, idle: true });
    await harness.emitSessionStart("startup");

    // */5 uses a deterministic 285s (4m45s) interval with no random jitter,
    // so 10 x 1s ticks (284s..275s) all format as "next 5m" and must emit zero extra setStatus calls.
    await harness.runCommand("loop", "5m check rpc status");
    const statusCountAfterCreate = harness.uiCalls.statuses.length;
    expect(harness.activeTimerCount).toBe(1);

    for (let i = 0; i < 10; i++) {
      harness.advanceMs(1_000);
      harness.tick();
    }
    expect(harness.uiCalls.statuses.length).toBe(statusCountAfterCreate);

    // Crossing the rounding boundary into "next 4m" emits exactly one update.
    harness.advanceMs(20_000);
    harness.tick();
    expect(harness.uiCalls.statuses.length).toBe(statusCountAfterCreate + 1);
    expect(harness.uiCalls.statuses.at(-1)?.text).toContain("next 4m");
  });
});

describe("cron_create, cron_list, and cron_delete tools", () => {
  it("validates 5-field vixie-cron expressions, boolean recurring, and rejects unsupported syntax or empty prompts", async () => {
    const harness = mountLoop();

    for (const badCron of [
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "* * L * *",
      "* * 15W * *",
      "* * ? * *",
      "0 9 * * MON",
      "0 9 * JAN *",
      "*/0 * * * *",
      "5-2 * * * *",
    ]) {
      await expect(
        harness.executeTool("cron_create", { cron: badCron, prompt: "check" }),
      ).rejects.toThrow(/cron/i);
    }

    await expect(
      harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "   " }),
    ).rejects.toThrow(/empty/i);
    await expect(
      harness.executeTool("cron_create", {
        cron: "*/5 * * * *",
        prompt: "check",
        recurring: "false",
      }),
    ).rejects.toThrow(/boolean/i);
  });

  it("creates recurring and one-shot jobs with 8-char IDs, 4m45s alignment on */5, deterministic jitter, and otherOneShots", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs });

    const fiveMin = await harness.executeTool("cron_create", {
      cron: "*/5 * * * *",
      prompt: "check deploy",
    });
    expect(fiveMin.details.id).toMatch(/^[0-9a-f]{8}$/);
    expect(fiveMin.details.recurring).toBe(true);
    expect(fiveMin.details.maxAgeMs).toBe(30 * 24 * 60 * 60 * 1_000);
    expect(fiveMin.details.nextFireAt).toBe(startMs + 285_000);
    expect(harness.appendedEntries.at(-1)?.customType).toBe("loop");
    expect(harness.uiCalls.statuses.at(-1)?.text).toContain("loop:");

    const hourly = await harness.executeTool("cron_create", {
      cron: "0 * * * *",
      prompt: "hourly check",
    });
    const rawHourly = new Date(2026, 11, 25, 11, 0, 0, 0).getTime();
    expect(hourly.details.nextFireAt).toBeGreaterThanOrEqual(rawHourly);
    expect(hourly.details.nextFireAt).toBeLessThanOrEqual(rawHourly + 30 * 60 * 1_000);

    const exactOneShot = await harness.executeTool("cron_create", {
      cron: "3 10 * * *",
      prompt: "remind exact",
      recurring: false,
    });
    expect(exactOneShot.details.recurring).toBe(false);
    expect(exactOneShot.details.maxAgeMs).toBeUndefined();
    expect(exactOneShot.details.nextFireAt).toBe(new Date(2026, 11, 25, 10, 3, 0, 0).getTime());
    expect(exactOneShot.details.otherOneShots).toEqual([]);

    const halfHourOneShot = await harness.executeTool("cron_create", {
      cron: "30 10 * * *",
      prompt: "remind half hour",
      recurring: false,
    });
    const rawHalfHour = new Date(2026, 11, 25, 10, 30, 0, 0).getTime();
    expect(halfHourOneShot.details.nextFireAt).toBeLessThanOrEqual(rawHalfHour);
    expect(halfHourOneShot.details.nextFireAt).toBeGreaterThanOrEqual(rawHalfHour - 90_000);
    expect(halfHourOneShot.details.otherOneShots).toHaveLength(1);
    expect(halfHourOneShot.details.otherOneShots[0]?.id).toBe(exactOneShot.details.id);

    // DOM + DOW OR semantics & DOW=7 (Sunday): 2026-12-27 is Sunday
    const domOrDow = await harness.executeTool("cron_create", {
      cron: "0 9 1 * 7",
      prompt: "sunday or 1st",
    });
    const sunday9am = new Date(2026, 11, 27, 9, 0, 0, 0).getTime();
    expect(domOrDow.details.nextFireAt).toBeGreaterThanOrEqual(sunday9am);
    expect(domOrDow.details.nextFireAt).toBeLessThanOrEqual(sunday9am + 30 * 60 * 1_000);

    // Always computes a strictly future timestamp across DST/boundary dates
    const dstHarness = mountLoop({ startTimeMs: Date.UTC(2026, 10, 1, 6, 5, 0) });
    const dstJob = await dstHarness.executeTool("cron_create", {
      cron: "*/10 * * * *",
      prompt: "dst safe",
    });
    expect(dstJob.details.nextFireAt).toBeGreaterThan(Date.UTC(2026, 10, 1, 6, 5, 0));
  });

  it("enforces the 50-task limit, clamps overdue nextFireAt in cron_list, and deletes jobs cleanly", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs, idle: false });

    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const created = await harness.executeTool("cron_create", {
        cron: "*/10 * * * *",
        prompt: `job ${i}`,
      });
      ids.push(created.details.id);
    }

    await expect(
      harness.executeTool("cron_create", { cron: "*/10 * * * *", prompt: "job 51" }),
    ).rejects.toThrow(/50/);

    harness.advanceMs(20 * 60 * 1_000);
    const listed = await harness.executeTool("cron_list", {});
    expect(listed.details.jobs).toHaveLength(50);
    for (const job of listed.details.jobs) {
      expect(job.nextFireAt).toBeGreaterThanOrEqual(harness.clock());
    }

    const del = await harness.executeTool("cron_delete", { id: ids[0]! });
    expect(del.details).toEqual({ id: ids[0] });
    await expect(harness.executeTool("cron_delete", { id: "deadbeef" })).rejects.toThrow(
      /not found/i,
    );

    const created51 = await harness.executeTool("cron_create", {
      cron: "*/10 * * * *",
      prompt: "job 51 ok",
    });
    expect(created51.details.id).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("schedule_wakeup tool and /loop slash commands", () => {
  it("clamps schedule_wakeup delaySeconds to 60..3600, surfaces noop, supports stop: true, and clears self-paced state on silent stop", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs });

    await expect(harness.executeTool("schedule_wakeup", {})).rejects.toThrow(/delaySeconds/i);
    await expect(
      harness.executeTool("schedule_wakeup", { delaySeconds: 120, prompt: "check" }),
    ).rejects.toThrow(/reason/i);

    // Outside /loop -> outsideLoop: true; below min clamps to 60s
    const low = await harness.executeTool("schedule_wakeup", {
      delaySeconds: 15,
      reason: "quick poll",
      prompt: "check status",
    });
    expect(low.details).toMatchObject({
      scheduledFor: startMs + 60_000,
      clampedDelaySeconds: 60,
      wasClamped: true,
      outsideLoop: true,
    });

    // Above max clamps to 3600s and surfaces noop: true in output and cron_list
    const high = await harness.executeTool("schedule_wakeup", {
      delaySeconds: 9_999,
      reason: "long wait",
      prompt: "check later",
      noop: true,
    });
    expect(high.details).toMatchObject({
      scheduledFor: startMs + 3_600_000,
      clampedDelaySeconds: 3_600,
      wasClamped: true,
      noop: true,
    });

    const listed = await harness.executeTool("cron_list", {});
    expect(listed.details.jobs).toHaveLength(1);
    expect(listed.details.jobs[0].humanSchedule).toContain("[noop]");
    const wakeupId = listed.details.jobs[0].id as string;
    const deleted = await harness.executeTool("cron_delete", { id: wakeupId });
    expect(deleted.details).toEqual({ id: wakeupId, endedLoopWakeup: true });

    // In-range fractional delay is rounded, NOT marked wasClamped
    const inRange = await harness.executeTool("schedule_wakeup", {
      delaySeconds: 120.4,
      reason: "steady",
      prompt: "poll",
    });
    expect(inRange.details.wasClamped).toBe(false);
    expect(inRange.details.clampedDelaySeconds).toBe(120);

    // stop: true cancels wakeup without touching recurring cron jobs
    await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "keep me" });
    const stopped = await harness.executeTool("schedule_wakeup", { stop: true });
    expect(stopped.details).toMatchObject({ stopped: true, cancelledWakeups: 1 });
    expect((await harness.executeTool("cron_list", {})).details.jobs).toHaveLength(1);

    const stoppedAgain = await harness.executeTool("schedule_wakeup", { stop: true });
    expect(stoppedAgain.details).toMatchObject({ stopped: true, cancelledWakeups: 0 });

    // Silent stop: self-paced /loop settles without calling schedule_wakeup -> clears selfPaced.active
    await harness.runCommand("loop", "watch silently");
    await harness.emitAgentSettled(false);
    const laterStandalone = await harness.executeTool("schedule_wakeup", {
      delaySeconds: 120,
      reason: "standalone",
      prompt: "later",
    });
    expect(laterStandalone.details.outsideLoop).toBe(true);
  });

  it("parses leading/trailing intervals with accurate boundary rounding (55m->1h, 23h->1d), rejects bare interval, and starts self-paced /loop immediately", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs, idle: true });

    // Interval with no prompt -> error, NOT a self-paced loop with prompt "5m"
    await harness.runCommand("loop", "5m");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
    expect(harness.sentMessages).toHaveLength(0);

    await harness.runCommand("loop", "5m check deploy");
    expect(harness.sentMessages).toHaveLength(0);
    await harness.runCommand("loop", "30s poll fast");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "7m poll seven");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "55m poll fiftyfive");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "90m poll ninety");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "23h poll twentythree");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "1.5m poll fractional");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "check PR comments every 2 hours");

    const list = (await harness.executeTool("cron_list", {})).details.jobs;
    expect(list.map((j: { cron: string; prompt: string }) => [j.cron, j.prompt])).toEqual([
      ["*/5 * * * *", "check deploy"],
      ["* * * * *", "poll fast"],
      ["*/6 * * * *", "poll seven"],
      ["0 * * * *", "poll fiftyfive"],
      ["0 */2 * * *", "poll ninety"],
      ["0 0 * * *", "poll twentythree"],
      ["*/2 * * * *", "poll fractional"],
      ["0 */2 * * *", "check PR comments"],
    ]);

    // Prompt-only self-paced -> starts first turn immediately & marks loop active
    await harness.runCommand("loop", "watch CI until green");
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.options).toMatchObject({ triggerTurn: true });
    expect(String(harness.sentMessages[0]?.message.content)).toContain("watch CI until green");

    const insideLoopWakeup = await harness.executeTool("schedule_wakeup", {
      delaySeconds: 180,
      reason: "CI still running",
      prompt: "check CI again",
    });
    expect(insideLoopWakeup.details.outsideLoop).toBeUndefined();
    expect(insideLoopWakeup.details.wasClamped).toBe(false);
  });

  it("supports bare /loop interactive management, !ctx.hasUI fallback, /loop list, and /loop stop <id|all>", async () => {
    const harness = mountLoop({ mode: "tui", hasUI: true });

    await harness.runCommand("loop", "");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/Usage: \/loop/i);
    await harness.runCommand("loop", "list");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/no scheduled/i);

    const j1 = (await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "one" }))
      .details.id as string;
    const j2 = (await harness.executeTool("cron_create", { cron: "*/10 * * * *", prompt: "two" }))
      .details.id as string;
    await harness.executeTool("schedule_wakeup", {
      delaySeconds: 120,
      reason: "wait",
      prompt: "three",
    });

    await harness.runCommand("loop", "list");
    const listText = harness.uiCalls.notifications.at(-1)?.message ?? "";
    expect(listText).toContain(j1);
    expect(listText).toContain(j2);
    expect(listText).toContain("self-paced");

    // Bare /loop opens select; picking j1 deletes j1
    harness.setSelectHandler(async (_title, choices) => choices.find((c) => c.includes(j1)));
    await harness.runCommand("loop", "");
    expect(harness.uiCalls.selects).toHaveLength(1);
    expect(
      (await harness.executeTool("cron_list", {})).details.jobs.map((j: { id: string }) => j.id),
    ).not.toContain(j1);

    // Bare /loop cancelled (undefined) leaves remaining intact
    harness.setSelectResult(undefined);
    await harness.runCommand("loop", "");
    expect((await harness.executeTool("cron_list", {})).details.jobs).toHaveLength(2);

    await harness.runCommand("loop", "stop deadbeef");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
    await harness.runCommand("loop", "stop");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");

    await harness.runCommand("loop", "stop all");
    expect((await harness.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(harness.uiCalls.statuses.at(-1)).toEqual({ key: "loop", text: undefined });

    // Resident mode with hasUI: false falls back to printing list on bare /loop
    const noUiRpc = mountLoop({ mode: "rpc", hasUI: false });
    const rpcJob = (
      await noUiRpc.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "rpc job" })
    ).details.id as string;
    await noUiRpc.runCommand("loop", "");
    expect(noUiRpc.uiCalls.selects).toHaveLength(0);
    expect(noUiRpc.uiCalls.notifications.at(-1)?.message).toContain(rpcJob);
  });
});

describe("scheduler tick, idle-only no-catch-up dispatch, UI prompt deferral, 30-day TTL, and session lifecycle", () => {
  it("runs a 1s unreffed timer only while tasks exist, defers during busy/pending/UI prompts, collapses missed fires, and deletes one-shots", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs, idle: false });
    await harness.emitSessionStart("startup");
    expect(harness.activeTimerCount).toBe(0);

    const fiveMin = (
      await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "check build" })
    ).details.id as string;
    const oneShot = (
      await harness.executeTool("cron_create", {
        cron: "3 10 * * *",
        prompt: "one time ping",
        recurring: false,
      })
    ).details.id as string;

    expect(harness.activeTimerCount).toBe(1);
    expect(harness.createdTimers[0]?.intervalMs).toBe(1_000);
    expect(harness.createdTimers[0]?.unreffed).toBe(true);

    // Busy -> does not fire
    harness.advanceMs(25 * 60 * 1_000);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(0);

    // Idle but pending messages -> does not fire
    harness.setIdle(true);
    harness.setPendingMessages(true);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(0);

    // Idle with open blocking UI prompt -> must NOT fire mid-dialog
    harness.setPendingMessages(false);
    await harness.emitUiPromptStart("select", "Ask User");
    harness.tick();
    expect(harness.sentMessages).toHaveLength(0);
    await harness.emitUiPromptEnd("select", "Ask User");

    // Idle, no pending messages, no UI prompt -> fires earliest due (oneShot) and marks session busy
    harness.tick();
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.message).toMatchObject({
      customType: "loop-tick",
      display: true,
    });
    expect(String(harness.sentMessages[0]?.message.content)).toContain(oneShot);
    expect(
      (await harness.executeTool("cron_list", {})).details.jobs.map((j: { id: string }) => j.id),
    ).toEqual([fiveMin]);

    // While oneShot's turn is running (idle === false), next tick does not fire fiveMin
    harness.tick();
    expect(harness.sentMessages).toHaveLength(1);

    // Aborted settle does NOT immediately fire overdue fiveMin
    await harness.emitAgentSettled(true);
    expect(harness.sentMessages).toHaveLength(1);

    // Normal idle tick fires overdue fiveMin ONCE (no catch-up) and reschedules +4m45s
    const fireTime = harness.clock();
    harness.tick();
    expect(harness.sentMessages).toHaveLength(2);
    expect(String(harness.sentMessages[1]?.message.content)).toContain(fiveMin);

    const afterFiveMin = (await harness.executeTool("cron_list", {})).details.jobs;
    expect(afterFiveMin[0].nextFireAt).toBe(fireTime + 285_000);

    // Settle back to idle -> immediate tick does NOT re-fire
    await harness.emitAgentSettled(false);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(2);

    // Deleting last job stops the timer
    await harness.executeTool("cron_delete", { id: fiveMin });
    expect(harness.activeTimerCount).toBe(0);
  });

  it("fires recurring jobs and self-paced wakeups one final time on 30-day TTL expiry and then deletes them", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs, idle: true });
    await harness.emitSessionStart("startup");

    const jobId = (
      await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "long runner" })
    ).details.id as string;

    harness.advanceMs(30 * 24 * 60 * 60 * 1_000 + 60_000);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(1);
    expect(String(harness.sentMessages[0]?.message.content)).toContain(jobId);
    expect((await harness.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(harness.activeTimerCount).toBe(0);

    // Self-paced wakeup hits 30-day expiry -> final iteration includes do-not-reschedule note
    await harness.emitAgentSettled(false);
    await harness.runCommand("loop", "watch deploy");
    const sentAfterStart = harness.sentMessages.length;
    await harness.executeTool("schedule_wakeup", {
      delaySeconds: 120,
      reason: "waiting for rollout",
      prompt: "check rollout status",
    });
    harness.setIdle(true);
    harness.advanceMs(30 * 24 * 60 * 60 * 1_000 + 120_000);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(sentAfterStart + 1);
    expect(String(harness.sentMessages.at(-1)?.message.content)).toContain("check rollout status");
    expect(String(harness.sentMessages.at(-1)?.message.content)).toContain("30-day limit");
    expect((await harness.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(harness.activeTimerCount).toBe(0);
  });

  it("restores valid jobs on resume/reload/session_tree, drops expired/past/corrupted jobs, never resurrects parent loops across /fork or CLI --fork, and cleans up on shutdown", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const h1 = mountLoop({ sessionId: "parent-sess", startTimeMs: startMs, idle: true });
    await h1.emitSessionStart("startup");

    const recurringId = (
      await h1.executeTool("cron_create", { cron: "*/10 * * * *", prompt: "still valid" })
    ).details.id as string;
    const pastOneShotId = (
      await h1.executeTool("cron_create", {
        cron: "5 10 * * *",
        prompt: "missed one shot",
        recurring: false,
      })
    ).details.id as string;
    const futureOneShotId = (
      await h1.executeTool("cron_create", {
        cron: "30 11 * * *",
        prompt: "future one shot",
        recurring: false,
      })
    ).details.id as string;
    await h1.executeTool("schedule_wakeup", {
      delaySeconds: 120,
      reason: "temp wakeup",
      prompt: "do not persist",
    });

    const latestJobs = (h1.appendedEntries.at(-1)?.data as { jobs: unknown[] }).jobs;
    const savedBranch = [
      {
        type: "custom",
        id: "bad-1",
        parentId: null,
        timestamp: "2026-12-25T10:00:00Z",
        customType: "loop",
        data: { sessionId: "parent-sess", jobs: [{ broken: true }] },
      },
      ...h1.getBranch(),
      {
        type: "custom",
        id: "mixed-1",
        parentId: "entry-1",
        timestamp: "2026-12-25T10:00:00Z",
        customType: "loop",
        data: {
          sessionId: "parent-sess",
          jobs: [
            ...latestJobs,
            {
              id: "badcron1",
              cron: "not a valid cron",
              humanSchedule: "bad",
              prompt: "skip me",
              recurring: true,
              createdAt: startMs,
              expiresAt: startMs + 30 * 24 * 60 * 60 * 1_000,
              nextFireAt: startMs + 60_000,
              lastFiredAt: null,
            },
            {
              id: "expired1",
              cron: "*/5 * * * *",
              humanSchedule: "Every 5 minutes",
              prompt: "already expired",
              recurring: true,
              createdAt: startMs - 31 * 24 * 60 * 60 * 1_000,
              expiresAt: startMs - 1_000,
              nextFireAt: startMs + 60_000,
              lastFiredAt: null,
            },
          ],
        },
      },
    ];
    await h1.emitSessionShutdown("resume");
    expect(h1.activeTimerCount).toBe(0);

    // Same-session resume 1h later: restores recurring + future one-shot; drops past one-shot, expired recurring, badcron1, and wakeup
    const resumeMs = new Date(2026, 11, 25, 11, 0, 0, 0).getTime();
    const h2 = mountLoop({
      sessionId: "parent-sess",
      startTimeMs: resumeMs,
      idle: true,
      initialBranch: savedBranch,
    });
    await h2.emitSessionStart("resume");

    const restored = (await h2.executeTool("cron_list", {})).details.jobs;
    expect(restored.map((j: { id: string }) => j.id).sort()).toEqual(
      [recurringId, futureOneShotId].sort(),
    );
    expect(restored.map((j: { id: string }) => j.id)).not.toContain(pastOneShotId);
    for (const j of restored) {
      expect(j.nextFireAt).toBeGreaterThan(resumeMs);
    }
    h2.tick();
    expect(h2.sentMessages).toHaveLength(0);

    // In-process /fork writes tombstone AND new sessionId -> reload/resume in fork NEVER resurrects parent loops
    const hFork = mountLoop({
      sessionId: "fork-sess",
      startTimeMs: resumeMs,
      idle: true,
      initialBranch: savedBranch,
    });
    await hFork.emitSessionStart("fork");
    expect((await hFork.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(hFork.activeTimerCount).toBe(0);

    const forkedBranch = hFork.getBranch();
    await hFork.emitSessionShutdown("reload");
    const hForkReloaded = mountLoop({
      sessionId: "fork-sess",
      startTimeMs: resumeMs,
      idle: true,
      initialBranch: forkedBranch,
    });
    await hForkReloaded.emitSessionStart("reload");
    expect((await hForkReloaded.executeTool("cron_list", {})).details.jobs).toEqual([]);

    // CLI `pi --fork` starts with reason: "startup" and a new sessionId -> also NEVER inherits parent loops
    const hCliFork = mountLoop({
      sessionId: "cli-fork-sess",
      startTimeMs: resumeMs,
      idle: true,
      initialBranch: savedBranch,
    });
    await hCliFork.emitSessionStart("startup");
    expect((await hCliFork.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(hCliFork.activeTimerCount).toBe(0);

    // session_tree switching to empty branch stops timer & clears status
    h2.setBranch([]);
    await h2.emitSessionTree("leaf-2", "leaf-1");
    expect((await h2.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(h2.activeTimerCount).toBe(0);
    expect(h2.uiCalls.statuses.at(-1)).toEqual({ key: "loop", text: undefined });

    // In-flight bare `/loop` select resolving AFTER session_shutdown does NOT touch invalidated ctx
    const hShut = mountLoop({ mode: "tui", hasUI: true });
    await hShut.emitSessionStart("startup");
    await hShut.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "pending select" });
    let resolveSelect!: (value: string | undefined) => void;
    hShut.setSelectHandler(
      () => new Promise<string | undefined>((resolve) => { resolveSelect = resolve; }),
    );
    const pendingManage = hShut.runCommand("loop", "");
    await hShut.emitSessionShutdown("quit");
    expect(hShut.activeTimerCount).toBe(0);
    resolveSelect("Stop all (1)");
    await expect(pendingManage).resolves.toBeUndefined();
  });

  it("fires overdue jobs on agent_settled and surfaces errors for full-queue /loop and concurrent-delete manage selection", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = mountLoop({ startTimeMs: startMs, idle: false });
    await harness.emitSessionStart("startup");

    const firstId = (
      await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "slot 0" })
    ).details.id as string;
    for (let i = 1; i < 50; i++) {
      await harness.executeTool("cron_create", { cron: "0 * * * *", prompt: `slot ${i}` });
    }
    await harness.runCommand("loop", "5m slot 51");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");

    harness.advanceMs(10 * 60 * 1_000);
    await harness.emitAgentSettled(false);
    expect(harness.sentMessages).toHaveLength(1);
    expect(String(harness.sentMessages[0]?.message.content)).toContain(firstId);

    // Concurrent delete while /loop manage menu is open notifies warning cleanly (and timer defers during menu!)
    let resolveMenu!: (value: string | undefined) => void;
    let firstChoice = "";
    harness.setSelectHandler(async (_title, choices) => {
      firstChoice = choices.find((c) => c.includes(firstId)) ?? "";
      return await new Promise<string | undefined>((resolve) => {
        resolveMenu = resolve;
      });
    });
    const pendingMenu = harness.runCommand("loop", "");
    await harness.executeTool("cron_delete", { id: firstId });
    resolveMenu(firstChoice);
    await pendingMenu;
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("warning");
  });
});
