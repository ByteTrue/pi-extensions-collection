import { describe, expect, it } from "vitest";
import { createLoopExtension } from "./loop.js";
import { createFakePiHarness } from "./test-helpers.js";

describe("loop extension registration, child isolation, unknown keys, and print/json guards", () => {
  it("registers cron_create, cron_list, cron_delete, schedule_wakeup and /loop in a normal session", () => {
    const harness = createFakePiHarness();
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    expect([...harness.tools.keys()].sort()).toEqual([
      "cron_create",
      "cron_delete",
      "cron_list",
      "schedule_wakeup",
    ]);
    expect([...harness.commands.keys()]).toEqual(["loop"]);
  });

  it("registers nothing in a subagent child session", () => {
    const harness = createFakePiHarness();
    createLoopExtension({
      isSubagentChild: true,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    expect([...harness.tools.keys()]).toEqual([]);
    expect([...harness.commands.keys()]).toEqual([]);
    expect([...harness.handlers.keys()]).toEqual([]);
  });

  it("declares additionalProperties: false on all tool schemas and rejects unknown keys", async () => {
    const harness = createFakePiHarness();
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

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
      const harness = createFakePiHarness({ mode, hasUI: false });
      createLoopExtension({
        isSubagentChild: false,
        clock: harness.clock,
        setInterval: harness.setInterval,
        clearInterval: harness.clearInterval,
      })(harness.api);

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
});

describe("cron_create, cron_list, and cron_delete tools", () => {
  it("validates 5-field vixie-cron expressions and rejects unsupported syntax or empty prompts", async () => {
    const harness = createFakePiHarness();
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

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
  });

  it("creates recurring and one-shot jobs with 8-char IDs, 4m45s alignment on */5, deterministic jitter, and otherOneShots", async () => {
    // 2026-12-25 10:00:00 local time (Friday, dow=5)
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = createFakePiHarness({ startTimeMs: startMs });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    // */5 * * * * -> 4m45s (285,000 ms) from creation for 5m prompt cache alignment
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

    // Hourly job -> next raw match is 11:00:00, deterministic late jitter in [0, 30m]
    const hourly = await harness.executeTool("cron_create", {
      cron: "0 * * * *",
      prompt: "hourly check",
    });
    const rawHourly = new Date(2026, 11, 25, 11, 0, 0, 0).getTime();
    expect(hourly.details.nextFireAt).toBeGreaterThanOrEqual(rawHourly);
    expect(hourly.details.nextFireAt).toBeLessThanOrEqual(rawHourly + 30 * 60 * 1_000);

    // One-shot at :03 (not :00 or :30) -> exact minute, no early jitter
    const exactOneShot = await harness.executeTool("cron_create", {
      cron: "3 10 * * *",
      prompt: "remind exact",
      recurring: false,
    });
    expect(exactOneShot.details.recurring).toBe(false);
    expect(exactOneShot.details.maxAgeMs).toBeUndefined();
    expect(exactOneShot.details.nextFireAt).toBe(new Date(2026, 11, 25, 10, 3, 0, 0).getTime());
    expect(exactOneShot.details.otherOneShots).toEqual([]);

    // One-shot at :30 -> up to 90s early, and lists prior unfired one-shot in otherOneShots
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

    // DOM + DOW OR semantics & DOW=7 (Sunday): 2026-12-27 is Sunday (dow=0/7), DOM=1 is Jan 1
    const domOrDow = await harness.executeTool("cron_create", {
      cron: "0 9 1 * 7",
      prompt: "sunday or 1st",
    });
    const sunday9am = new Date(2026, 11, 27, 9, 0, 0, 0).getTime();
    expect(domOrDow.details.nextFireAt).toBeGreaterThanOrEqual(sunday9am);
    expect(domOrDow.details.nextFireAt).toBeLessThanOrEqual(sunday9am + 30 * 60 * 1_000);
  });

  it("enforces the 50-task limit, clamps overdue nextFireAt in cron_list, and deletes jobs cleanly", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = createFakePiHarness({ startTimeMs: startMs, idle: false });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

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

    // Advance past due time while busy -> cron_list must never report nextFireAt earlier than now
    harness.advanceMs(20 * 60 * 1_000);
    const listed = await harness.executeTool("cron_list", {});
    expect(listed.details.jobs).toHaveLength(50);
    for (const job of listed.details.jobs) {
      expect(job.nextFireAt).toBeGreaterThanOrEqual(harness.clock());
    }

    // Deleting frees a slot, deleting unknown ID errors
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
  it("clamps schedule_wakeup delaySeconds to 60..3600, supports stop: true, and integrates with cron_list/cron_delete", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = createFakePiHarness({ startTimeMs: startMs });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    // Missing fields when stop != true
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

    // Above max clamps to 3600s and replaces prior wakeup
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
    });

    // Appears in cron_list and can be cancelled by cron_delete with endedLoopWakeup: true
    const listed = await harness.executeTool("cron_list", {});
    expect(listed.details.jobs).toHaveLength(1);
    const wakeupId = listed.details.jobs[0].id as string;
    const deleted = await harness.executeTool("cron_delete", { id: wakeupId });
    expect(deleted.details).toEqual({ id: wakeupId, endedLoopWakeup: true });

    // stop: true cancels wakeup without touching recurring cron jobs
    await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "keep me" });
    await harness.executeTool("schedule_wakeup", {
      delaySeconds: 300,
      reason: "check CI",
      prompt: "poll CI",
    });
    const stopped = await harness.executeTool("schedule_wakeup", { stop: true });
    expect(stopped.details).toMatchObject({ stopped: true, cancelledWakeups: 1 });
    expect((await harness.executeTool("cron_list", {})).details.jobs).toHaveLength(1);

    const stoppedAgain = await harness.executeTool("schedule_wakeup", { stop: true });
    expect(stoppedAgain.details).toMatchObject({ stopped: true, cancelledWakeups: 0 });
  });

  it("parses leading/trailing intervals with rounding, creates cron jobs without immediate fire, and starts self-paced /loop immediately", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = createFakePiHarness({ startTimeMs: startMs, idle: true });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    // Leading 5m -> */5 * * * *, does NOT immediately send a turn message
    await harness.runCommand("loop", "5m check deploy");
    expect(harness.sentMessages).toHaveLength(0);
    let list = (await harness.executeTool("cron_list", {})).details.jobs;
    expect(list[0]).toMatchObject({ cron: "*/5 * * * *", prompt: "check deploy", recurring: true });

    // 30s rounds up to 1m (* * * * *), 7m rounds to 6m (*/6), 90m rounds to 2h (0 */2 * * *)
    await harness.runCommand("loop", "30s poll fast");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "7m poll seven");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);
    await harness.runCommand("loop", "90m poll ninety");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/round/i);

    // Trailing `every 2 hours`
    await harness.runCommand("loop", "check PR comments every 2 hours");
    list = (await harness.executeTool("cron_list", {})).details.jobs;
    expect(list.map((j: { cron: string; prompt: string }) => [j.cron, j.prompt])).toEqual([
      ["*/5 * * * *", "check deploy"],
      ["* * * * *", "poll fast"],
      ["*/6 * * * *", "poll seven"],
      ["0 */2 * * *", "poll ninety"],
      ["0 */2 * * *", "check PR comments"],
    ]);

    // Prompt-only self-paced -> starts first turn immediately & marks loop active (outsideLoop omitted)
    await harness.runCommand("loop", "watch CI until green");
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.options).toMatchObject({ triggerTurn: true });
    expect(String(harness.sentMessages[0]?.message.content)).toContain("watch CI until green");
    expect(String(harness.sentMessages[0]?.message.content)).toContain("schedule_wakeup");

    const insideLoopWakeup = await harness.executeTool("schedule_wakeup", {
      delaySeconds: 180,
      reason: "CI still running",
      prompt: "check CI again",
    });
    expect(insideLoopWakeup.details.outsideLoop).toBeUndefined();
    expect(insideLoopWakeup.details.wasClamped).toBe(false);
  });

  it("supports bare /loop interactive management, /loop list, and /loop stop <id|all>", async () => {
    const harness = createFakePiHarness({ mode: "tui", hasUI: true });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    // Empty bare /loop prints usage; empty /loop list notifies no tasks
    await harness.runCommand("loop", "");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/Usage: \/loop/i);
    await harness.runCommand("loop", "list");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/no scheduled/i);

    // Create two jobs + one wakeup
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
    expect((await harness.executeTool("cron_list", {})).details.jobs.map((j: { id: string }) => j.id)).not.toContain(j1);

    // Bare /loop cancelled (undefined) leaves remaining intact
    harness.setSelectResult(undefined);
    await harness.runCommand("loop", "");
    expect((await harness.executeTool("cron_list", {})).details.jobs).toHaveLength(2);

    // /loop stop unknown ID notifies error; /loop stop all clears everything & clears status badge
    await harness.runCommand("loop", "stop deadbeef");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
    await harness.runCommand("loop", "stop");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");

    await harness.runCommand("loop", "stop all");
    expect((await harness.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(harness.uiCalls.statuses.at(-1)).toEqual({ key: "loop", text: undefined });
  });
});

describe("scheduler tick, idle-only no-catch-up dispatch, 30-day TTL, and session lifecycle", () => {
  it("runs a 1s unreffed timer only while tasks exist, fires only when idle with no pending messages, collapses missed fires (no catch-up), and deletes one-shots after firing", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = createFakePiHarness({ startTimeMs: startMs, idle: false });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);

    await harness.emitSessionStart("startup");
    expect(harness.activeTimerCount).toBe(0);

    // Create */5 recurring job + 10:03 exact one-shot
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

    // Advance 25 minutes while busy (multiple 5m periods missed + one-shot overdue)
    harness.advanceMs(25 * 60 * 1_000);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(0);

    // Idle but pending user message queued -> still must NOT fire
    harness.setIdle(true);
    harness.setPendingMessages(true);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(0);

    // Idle with no pending messages -> fires one due job (no catch-up: fires once per tick, earliest due first)
    harness.setPendingMessages(false);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.message).toMatchObject({
      customType: "loop-tick",
      display: true,
    });
    expect(harness.sentMessages[0]?.options).toMatchObject({ triggerTurn: true });
    expect(String(harness.sentMessages[0]?.message.content)).toContain(oneShot);
    expect(String(harness.sentMessages[0]?.message.content)).toContain("one time ping");

    // One-shot deleted itself after firing
    const afterOneShot = (await harness.executeTool("cron_list", {})).details.jobs;
    expect(afterOneShot.map((j: { id: string }) => j.id)).toEqual([fiveMin]);

    // Next idle tick fires the overdue */5 job ONCE (not 5 times) and reschedules +4m45s from now
    const fireTime = harness.clock();
    harness.tick();
    expect(harness.sentMessages).toHaveLength(2);
    expect(String(harness.sentMessages[1]?.message.content)).toContain(fiveMin);
    expect(String(harness.sentMessages[1]?.message.content)).toContain("check build");

    const afterFiveMin = (await harness.executeTool("cron_list", {})).details.jobs;
    expect(afterFiveMin[0].nextFireAt).toBe(fireTime + 285_000);

    // Immediate next tick does NOT re-fire (no catch-up)
    harness.tick();
    expect(harness.sentMessages).toHaveLength(2);

    // Deleting last job stops the interval timer
    await harness.executeTool("cron_delete", { id: fiveMin });
    expect(harness.activeTimerCount).toBe(0);
  });

  it("fires recurring jobs one final time on 30-day TTL expiry and then deletes them, and fires self-paced wakeups once", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const harness = createFakePiHarness({ startTimeMs: startMs, idle: true });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);
    await harness.emitSessionStart("startup");

    const jobId = (
      await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "long runner" })
    ).details.id as string;

    // Jump past 30-day TTL -> fires one last time, then auto-deletes
    harness.advanceMs(30 * 24 * 60 * 60 * 1_000 + 60_000);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(1);
    expect(String(harness.sentMessages[0]?.message.content)).toContain(jobId);
    expect((await harness.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(harness.activeTimerCount).toBe(0);

    // Self-paced wakeup fires once when due and clears pending wakeup
    await harness.runCommand("loop", "watch deploy");
    const sentAfterStart = harness.sentMessages.length;
    await harness.executeTool("schedule_wakeup", {
      delaySeconds: 120,
      reason: "waiting for rollout",
      prompt: "check rollout status",
    });
    harness.advanceMs(120_000);
    harness.tick();
    expect(harness.sentMessages).toHaveLength(sentAfterStart + 1);
    expect(String(harness.sentMessages.at(-1)?.message.content)).toContain("check rollout status");
    expect((await harness.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(harness.activeTimerCount).toBe(0);
  });

  it("restores valid cron jobs on resume/reload/session_tree without catch-up or wakeups, does not inherit on fork, and cleans timers/dialogs on session_shutdown", async () => {
    const startMs = new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
    const h1 = createFakePiHarness({ startTimeMs: startMs, idle: true });
    createLoopExtension({
      isSubagentChild: false,
      clock: h1.clock,
      setInterval: h1.setInterval,
      clearInterval: h1.clearInterval,
    })(h1.api);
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

    const savedBranch = [
      { type: "custom", id: "bad-1", parentId: null, timestamp: "2026-12-25T10:00:00Z", customType: "loop", data: { jobs: [{ broken: true }] } },
      ...h1.getBranch(),
      {
        type: "custom",
        id: "mixed-1",
        parentId: "entry-1",
        timestamp: "2026-12-25T10:00:00Z",
        customType: "loop",
        data: {
          jobs: [
            ...((h1.appendedEntries.at(-1)?.data as { jobs: unknown[] }).jobs),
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
          ],
        },
      },
    ];
    await h1.emitSessionShutdown("resume");
    expect(h1.activeTimerCount).toBe(0);

    // Resume 1 hour later (11:00:00): recurring & future one-shot restored with future nextFireAt;
    // past one-shot (10:05) and self-paced wakeup dropped; no immediate catch-up fire!
    const resumeMs = new Date(2026, 11, 25, 11, 0, 0, 0).getTime();
    const h2 = createFakePiHarness({ startTimeMs: resumeMs, idle: true, initialBranch: savedBranch });
    createLoopExtension({
      isSubagentChild: false,
      clock: h2.clock,
      setInterval: h2.setInterval,
      clearInterval: h2.clearInterval,
    })(h2.api);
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

    // Fork does NOT inherit scheduled loops
    const hFork = createFakePiHarness({ startTimeMs: resumeMs, idle: true, initialBranch: savedBranch });
    createLoopExtension({
      isSubagentChild: false,
      clock: hFork.clock,
      setInterval: hFork.setInterval,
      clearInterval: hFork.clearInterval,
    })(hFork.api);
    await hFork.emitSessionStart("fork");
    expect((await hFork.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(hFork.activeTimerCount).toBe(0);

    // session_tree switching to empty branch stops timer & clears status
    h2.setBranch([]);
    await h2.emitSessionTree("leaf-2", "leaf-1");
    expect((await h2.executeTool("cron_list", {})).details.jobs).toEqual([]);
    expect(h2.activeTimerCount).toBe(0);
    expect(h2.uiCalls.statuses.at(-1)).toEqual({ key: "loop", text: undefined });

    // In-flight bare `/loop` select resolving AFTER session_shutdown does NOT touch invalidated ctx
    const hShut = createFakePiHarness({ mode: "tui", hasUI: true });
    createLoopExtension({
      isSubagentChild: false,
      clock: hShut.clock,
      setInterval: hShut.setInterval,
      clearInterval: hShut.clearInterval,
    })(hShut.api);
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
    const harness = createFakePiHarness({ startTimeMs: startMs, idle: false });
    createLoopExtension({
      isSubagentChild: false,
      clock: harness.clock,
      setInterval: harness.setInterval,
      clearInterval: harness.clearInterval,
    })(harness.api);
    await harness.emitSessionStart("startup");

    // Fill 50 slots, then /loop 5m ... notifies error
    const firstId = (
      await harness.executeTool("cron_create", { cron: "*/5 * * * *", prompt: "slot 0" })
    ).details.id as string;
    for (let i = 1; i < 50; i++) {
      await harness.executeTool("cron_create", { cron: "0 * * * *", prompt: `slot ${i}` });
    }
    await harness.runCommand("loop", "5m slot 51");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");

    // Overdue job fires immediately on agent_settled once idle
    harness.advanceMs(10 * 60 * 1_000);
    harness.setIdle(true);
    await harness.emitAgentSettled(false);
    expect(harness.sentMessages).toHaveLength(1);
    expect(String(harness.sentMessages[0]?.message.content)).toContain(firstId);

    // Concurrent delete while /loop manage menu is open notifies warning cleanly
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
