import { describe, expect, it } from "vitest";
import { createGoalExtension } from "./goal.js";
import { createFakePiHarness } from "./test-helpers.js";

const noBg = () => [];

describe("goal extension registration and child-session isolation", () => {
  it("registers goal_get, goal_create, goal_update and /goal in a normal session", () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    expect([...harness.tools.keys()].sort()).toEqual([
      "goal_create",
      "goal_get",
      "goal_update",
    ]);
    expect([...harness.commands.keys()]).toEqual(["goal"]);
  });

  it("registers nothing in a subagent child session", () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: true, runningBackgroundWork: noBg })(harness.api);

    expect([...harness.tools.keys()]).toEqual([]);
    expect([...harness.commands.keys()]).toEqual([]);
    expect([...harness.handlers.keys()]).toEqual([]);
  });

  it("declares additionalProperties: false on all tool schemas and rejects unknown keys", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    for (const name of ["goal_get", "goal_create", "goal_update"]) {
      const tool = harness.tools.get(name)!;
      expect((tool.parameters as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    }

    await expect(harness.executeTool("goal_get", { extra: 1 })).rejects.toThrow(/unknown/i);
    await expect(
      harness.executeTool("goal_create", { objective: "Ship it", extra: 1 }),
    ).rejects.toThrow(/unknown/i);
    await expect(
      harness.executeTool("goal_update", { status: "complete", extra: 1 }),
    ).rejects.toThrow(/unknown/i);
  });
});

describe("goal_get, goal_create, and goal_update tools", () => {
  it("returns null goal when none exists", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => 1_700_000_000_000,
    })(harness.api);

    const res = await harness.executeTool("goal_get", {});
    expect(res.details).toEqual({
      goal: null,
      remainingTokens: null,
      completionBudgetReport: null,
    });
  });

  it("creates an active goal with trimmed objective and optional token_budget, and validates bounds without wiping turn state", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await expect(harness.executeTool("goal_create", { objective: "   " })).rejects.toThrow(/empty/i);
    await expect(
      harness.executeTool("goal_create", { objective: "a".repeat(4_001) }),
    ).rejects.toThrow(/4,000|4000/);
    await expect(
      harness.executeTool("goal_create", { objective: "Ship it", token_budget: 0 }),
    ).rejects.toThrow(/budget/i);

    const created = await harness.executeTool("goal_create", {
      objective: "  Ship release v2  ",
      token_budget: 500_000,
    });
    expect(created.details.goal).toMatchObject({
      objective: "Ship release v2",
      status: "active",
      tokenBudget: 500_000,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
    });
    expect(typeof created.details.goal.goalId).toBe("string");
    expect(created.details.remainingTokens).toBe(500_000);
    expect(created.details.completionBudgetReport).toBeNull();
    expect(harness.appendedEntries.at(-1)?.customType).toBe("goal");
    expect(harness.uiCalls.statuses.at(-1)).toEqual({
      key: "goal",
      text: expect.stringContaining("active"),
    });

    const fetched = await harness.executeTool("goal_get", {});
    expect(fetched.details.goal).toEqual(created.details.goal);
    expect(fetched.details.remainingTokens).toBe(500_000);
  });

  it("rejects goal_create while an unfinished goal exists, allows replacing a complete goal, and preserves turn state on rejected create", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    const first = await harness.executeTool("goal_create", { objective: "First goal" });
    await expect(
      harness.executeTool("goal_create", { objective: "Second goal" }),
    ).rejects.toThrow(/already exists|unfinished/i);

    await harness.executeTool("goal_update", { status: "paused" });
    await expect(
      harness.executeTool("goal_create", { objective: "Second goal" }),
    ).rejects.toThrow(/already exists|unfinished/i);

    now += 65_000;
    const completed = await harness.executeTool("goal_update", { status: "complete" });
    expect(completed.details.goal.status).toBe("complete");

    // Failed goal_create after complete must not wipe state
    await expect(harness.executeTool("goal_create", { objective: "  " })).rejects.toThrow(/empty/i);
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("complete");

    now += 5_000;
    const second = await harness.executeTool("goal_create", { objective: "Second goal" });
    expect(second.details.goal.objective).toBe("Second goal");
    expect(second.details.goal.status).toBe("active");
    expect(second.details.goal.goalId).not.toBe(first.details.goal.goalId);
    expect(second.details.goal.tokensUsed).toBe(0);
    expect(second.details.goal.timeUsedSeconds).toBe(0);
  });

  it("validates goal_update transitions, rejects system statuses, and protects terminal statuses (budget_limited and complete)", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await expect(harness.executeTool("goal_update", { status: "complete" })).rejects.toThrow(
      /no .*goal/i,
    );

    await harness.executeTool("goal_create", { objective: "Migrate DB", token_budget: 1_000 });
    await expect(harness.executeTool("goal_update", { status: "active" })).rejects.toThrow(
      /complete.*blocked.*paused/i,
    );
    await expect(harness.executeTool("goal_update", { status: "usage_limited" })).rejects.toThrow(
      /complete.*blocked.*paused/i,
    );
    await expect(harness.executeTool("goal_update", { status: "budget_limited" })).rejects.toThrow(
      /complete.*blocked.*paused/i,
    );

    // Trigger budget_limited via turn_end usage accounting
    await harness.emitTurnStart(0, now);
    now += 10_000;
    await harness.emitTurnEnd({
      turnIndex: 0,
      text: "working",
      usage: { input: 900, output: 200, cacheRead: 0 },
    });

    const afterBudget = await harness.executeTool("goal_get", {});
    expect(afterBudget.details.goal.status).toBe("budget_limited");

    // budget_limited takes precedence over paused/blocked
    const tryPause = await harness.executeTool("goal_update", { status: "paused" });
    expect(tryPause.details.goal.status).toBe("budget_limited");
    const tryBlock = await harness.executeTool("goal_update", { status: "blocked" });
    expect(tryBlock.details.goal.status).toBe("budget_limited");

    // budget_limited -> complete IS allowed and emits completionBudgetReport
    const done = await harness.executeTool("goal_update", { status: "complete" });
    expect(done.details.goal.status).toBe("complete");
    expect(done.details.completionBudgetReport).toContain("1100");
    expect(done.details.completionBudgetReport).toContain("1000");

    // Terminal complete cannot be downgraded back to paused or blocked
    expect((await harness.executeTool("goal_update", { status: "paused" })).details.goal.status).toBe(
      "complete",
    );
    expect((await harness.executeTool("goal_update", { status: "blocked" })).details.goal.status).toBe(
      "complete",
    );
  });
});

describe("/goal slash commands", () => {
  it("shows usage when bare /goal runs with no active goal, and full summary when a goal exists", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => 1_700_000_000_000,
    })(harness.api);

    await harness.runCommand("goal", "");
    expect(harness.uiCalls.notifications.at(-1)?.message).toMatch(/Usage: \/goal/i);

    await harness.runCommand("goal", "--budget 500k Implement OAuth");
    await harness.runCommand("goal", "");
    const summary = harness.uiCalls.notifications.at(-1)?.message ?? "";
    expect(summary).toContain("Status: active");
    expect(summary).toContain("Objective: Implement OAuth");
    expect(summary).toContain("Token budget: 500,000");
  });

  it("creates a goal with optional --budget and starts a turn when idle, or steers when streaming", async () => {
    const harness = createFakePiHarness({ idle: true });
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => 1_700_000_000_000,
    })(harness.api);

    await harness.runCommand("goal", "--budget 2m Refactor auth");
    const fetched = await harness.executeTool("goal_get", {});
    expect(fetched.details.goal).toMatchObject({
      objective: "Refactor auth",
      status: "active",
      tokenBudget: 2_000_000,
    });
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.options).toMatchObject({ triggerTurn: true });
    expect(harness.sentMessages[0]?.message.display).toBe(false);
    expect(String(harness.sentMessages[0]?.message.content)).toContain("Refactor auth");
    expect(harness.waitForIdleCalls).toBe(0);

    // Replacing while streaming asks confirm in UI mode, then steers active run
    harness.setIdle(false);
    harness.setConfirmResult(true);
    await harness.runCommand("goal", "Pivot to billing");
    expect(harness.uiCalls.confirms).toHaveLength(1);
    expect(harness.uiCalls.confirms[0]?.title).toBe("Replace goal?");
    expect(harness.sentMessages.at(-1)?.options).toMatchObject({
      deliverAs: "steer",
      triggerTurn: true,
    });
    expect(String(harness.sentMessages.at(-1)?.message.content)).toContain("Pivot to billing");
    expect(String(harness.sentMessages.at(-1)?.message.content)).toContain("remaining_tokens=unbounded");
  });

  it("cancels replacement when user declines confirm, skips confirm in -p mode, and awaits waitForIdle in print/json modes", async () => {
    const uiHarness = createFakePiHarness({ mode: "tui", hasUI: true });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(uiHarness.api);

    await uiHarness.runCommand("goal", "Original");
    uiHarness.setConfirmResult(false);
    await uiHarness.runCommand("goal", "Replacement");
    expect((await uiHarness.executeTool("goal_get", {})).details.goal.objective).toBe("Original");

    // Replacing a completed goal does NOT prompt
    await uiHarness.executeTool("goal_update", { status: "complete" });
    uiHarness.setConfirmResult(false);
    await uiHarness.runCommand("goal", "After complete");
    expect(uiHarness.uiCalls.confirms).toHaveLength(1);
    expect((await uiHarness.executeTool("goal_get", {})).details.goal.objective).toBe("After complete");

    // Non-interactive print mode replaces without confirm and awaits waitForIdle on start and resume
    const printHarness = createFakePiHarness({ mode: "print", hasUI: false, idle: true });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(printHarness.api);
    await printHarness.runCommand("goal", "First print goal");
    expect(printHarness.waitForIdleCalls).toBe(1);
    await printHarness.runCommand("goal", "Second print goal");
    expect(printHarness.uiCalls.confirms).toHaveLength(0);
    expect(printHarness.waitForIdleCalls).toBe(2);
    expect((await printHarness.executeTool("goal_get", {})).details.goal.objective).toBe(
      "Second print goal",
    );

    await printHarness.runCommand("goal", "pause");
    await printHarness.runCommand("goal", "resume");
    expect(printHarness.waitForIdleCalls).toBe(3);
  });

  it("supports /goal edit (editor, inline, cancel, validation errors, exhausted-budget reopen), /goal pause, /goal resume, and /goal clear", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness({ idle: true });
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await harness.runCommand("goal", "--budget 10k Original task");
    const originalId = (await harness.executeTool("goal_get", {})).details.goal.goalId;

    // Inline edit preserves goalId and budget; while streaming it injects objective_updated steer
    harness.setIdle(false);
    await harness.runCommand("goal", "edit Refined task");
    let state = (await harness.executeTool("goal_get", {})).details.goal;
    expect(state.goalId).toBe(originalId);
    expect(state.objective).toBe("Refined task");
    expect(state.tokenBudget).toBe(10_000);
    expect(harness.sentMessages.at(-1)?.message.customType).toBe("goal-objective-updated");
    expect(harness.sentMessages.at(-1)?.options).toMatchObject({ deliverAs: "steer", triggerTurn: true });

    // Editor-based edit (bare `/goal edit`)
    harness.setIdle(true);
    harness.setEditorResult("Edited via dialog");
    await harness.runCommand("goal", "edit");
    expect(harness.uiCalls.editors).toHaveLength(1);
    expect(harness.uiCalls.editors[0]?.prefill).toBe("Refined task");
    state = (await harness.executeTool("goal_get", {})).details.goal;
    expect(state.objective).toBe("Edited via dialog");

    // Editor cancelled (undefined) -> leaves objective untouched
    harness.setEditorResult(undefined);
    await harness.runCommand("goal", "edit");
    expect((await harness.executeTool("goal_get", {})).details.goal.objective).toBe("Edited via dialog");

    // Editor returns invalid empty/oversized objective -> error notification, leaves objective untouched
    harness.setEditorResult("   ");
    await harness.runCommand("goal", "edit");
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
    expect((await harness.executeTool("goal_get", {})).details.goal.objective).toBe("Edited via dialog");

    await harness.runCommand("goal", `edit ${"x".repeat(4_001)}`);
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
    expect((await harness.executeTool("goal_get", {})).details.goal.objective).toBe("Edited via dialog");

    // Pause -> Resume immediately starts continuation when idle
    const sentBeforeResume = harness.sentMessages.length;
    await harness.runCommand("goal", "pause");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("paused");

    await harness.runCommand("goal", "resume");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");
    expect(harness.sentMessages.length).toBe(sentBeforeResume + 1);
    expect(harness.sentMessages.at(-1)?.options).toMatchObject({ triggerTurn: true });

    // Edit on non-exhausted complete resets status to active
    await harness.executeTool("goal_update", { status: "complete" });
    await harness.runCommand("goal", "edit Reopened task");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");

    // Exhaust budget, mark complete, then /goal edit -> must become budget_limited, NOT bypass budget into active
    await harness.emitTurnStart(0, now);
    await harness.emitTurnEnd({ turnIndex: 0, text: "heavy", usage: { input: 10_000, output: 100 } });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("budget_limited");
    await harness.executeTool("goal_update", { status: "complete" });
    await harness.runCommand("goal", "edit Cannot bypass budget");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("budget_limited");

    // Clear removes goal and clears status badge
    await harness.runCommand("goal", "clear");
    expect((await harness.executeTool("goal_get", {})).details.goal).toBeNull();
    expect(harness.uiCalls.statuses.at(-1)).toEqual({ key: "goal", text: undefined });

    // Bare `/goal edit` with !ctx.hasUI notifies usage error
    const headless = createFakePiHarness({ mode: "print", hasUI: false });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(headless.api);
    await headless.runCommand("goal", "Headless task");
    await headless.runCommand("goal", "edit");
    expect(headless.uiCalls.notifications.at(-1)?.level).toBe("error");
    expect(headless.uiCalls.notifications.at(-1)?.message).toContain("/goal edit <new objective>");
  });

  it("rejects invalid --budget forms or >4000 char objectives in /goal without mutating state", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    for (const bad of [
      "--budget",
      "--budget=",
      "--budget= Fix tests",
      "--budget abc Do stuff",
      "--budget 0 Do stuff",
      "--budget 1.5 Do stuff",
      "x".repeat(4_001),
    ]) {
      await harness.runCommand("goal", bad);
      expect((await harness.executeTool("goal_get", {})).details.goal).toBeNull();
      expect(harness.uiCalls.notifications.at(-1)?.level).toBe("error");
    }

    // Decimal shorthand WITH k/m unit IS accepted (e.g. 1.5m = 1,500,000)
    await harness.runCommand("goal", "--budget=1.5m Valid shorthand");
    expect((await harness.executeTool("goal_get", {})).details.goal).toMatchObject({
      objective: "Valid shorthand",
      tokenBudget: 1_500_000,
    });
  });

  it("keeps status budget_limited if /goal resume is called after budget is already exhausted", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness({ idle: true });
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await harness.runCommand("goal", "--budget 500 Short task");
    await harness.emitTurnStart(0, now);
    now += 5_000;
    await harness.emitTurnEnd({
      turnIndex: 0,
      text: "done half",
      usage: { input: 400, output: 200, cacheRead: 0 },
    });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("budget_limited");

    const sentBefore = harness.sentMessages.length;
    await harness.runCommand("goal", "resume");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("budget_limited");
    expect(harness.sentMessages.length).toBe(sentBefore);
    expect(harness.uiCalls.notifications.at(-1)?.level).toBe("warning");
  });
});

describe("before_agent_start injection, turn accounting, budget_limited steering, and continuation", () => {
  it("injects goal_objective section for both user and custom run starts while active, and omits when paused", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    const beforeNone = await harness.emitBeforeAgentStart("hello");
    expect(beforeNone.event.systemPromptOptions.sections["goal_objective"]).toBeUndefined();

    await harness.runCommand("goal", "--budget 50k Fix <tag> & verify");

    // Both user-initiated and custom-message-initiated runs get the section
    for (const startInput of [
      "continue",
      { customType: "goal-start", content: "start", display: false },
    ] as const) {
      const res = await harness.emitBeforeAgentStart(startInput);
      const section = res.event.systemPromptOptions.sections["goal_objective"];
      expect(section).toBeDefined();
      expect(section).toContain("<untrusted_objective>Fix &lt;tag&gt; &amp; verify</untrusted_objective>");
      expect(section).toContain("token_budget: 50000");
    }

    await harness.runCommand("goal", "pause");
    const beforePaused = await harness.emitBeforeAgentStart("side question");
    expect(beforePaused.event.systemPromptOptions.sections["goal_objective"]).toBeUndefined();
  });

  it("accounts Pi normalized non-cached tokens (input + cacheWrite + output, ignoring cacheRead) and emits budget_limit steering on tool loop", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await harness.runCommand("goal", "--budget 1000 Ship migration");

    // Under Pi's normalized Usage, input ALREADY excludes cacheRead and cacheWrite:
    // input=400, cacheWrite=100, cacheRead=40_000, output=200 => delta = 400 + 100 + 200 = 700 (< 1000)
    await harness.emitTurnStart(0, now);
    now += 15_000;
    const turn0 = await harness.emitTurnEnd({
      turnIndex: 0,
      text: "step 1",
      usage: { input: 400, cacheWrite: 100, cacheRead: 40_000, output: 200 },
      toolResults: [{ role: "toolResult", toolCallId: "t1" }],
    });
    expect(turn0).toBeUndefined();
    expect((await harness.executeTool("goal_get", {})).details.goal).toMatchObject({
      status: "active",
      tokensUsed: 700,
      timeUsedSeconds: 15,
    });

    // Turn 1: hits budget (delta = 300 + 100 = 400 => 1100 >= 1000) with pending toolResults
    await harness.emitTurnStart(1, now);
    now += 10_000;
    const turn1 = await harness.emitTurnEnd({
      turnIndex: 1,
      text: "step 2",
      usage: { input: 300, cacheRead: 50_000, output: 100 },
      toolResults: [{ role: "toolResult", toolCallId: "t2" }],
    });
    expect((await harness.executeTool("goal_get", {})).details.goal).toMatchObject({
      status: "budget_limited",
      tokensUsed: 1100,
      timeUsedSeconds: 25,
    });
    expect(turn1?.entries).toHaveLength(1);
    expect(turn1?.entries?.[0]).toMatchObject({
      type: "custom_message",
      customType: "goal-budget-limit",
      display: false,
    });
    expect(String((turn1?.entries?.[0] as { content: string }).content)).toContain(
      "<untrusted_objective>Ship migration</untrusted_objective>",
    );

    // Wrap-up turn settles -> must NOT inject continuation
    expect(await harness.emitAgentBeforeSettle("completed")).toBeUndefined();
  });

  it("does not bill an old in-flight turn's tokens to a newly replaced goal", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness({ idle: false });
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await harness.runCommand("goal", "Old goal");
    await harness.emitTurnStart(0, now);

    // User replaces goal while turn 0 is still streaming
    harness.setConfirmResult(true);
    await harness.runCommand("goal", "--budget 500 Brand new goal");

    // Old turn 0 finishes with 2,000 tokens -> must NOT be billed to Brand new goal
    now += 30_000;
    await harness.emitTurnEnd({
      turnIndex: 0,
      text: "old turn output",
      usage: { input: 1_500, output: 500 },
    });
    expect((await harness.executeTool("goal_get", {})).details.goal).toMatchObject({
      objective: "Brand new goal",
      status: "active",
      tokensUsed: 0,
      timeUsedSeconds: 0,
    });
  });

  it("injects atomic continuation carrying current untrusted_objective at agent_before_settle, and holds while Background Work is running", async () => {
    let activeBg: Array<{ kind: "shell" | "subagent"; id: string; label: string }> = [
      { kind: "subagent", id: "sub-1", label: "running tests" },
    ];
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: () => activeBg,
    })(harness.api);

    // Goal created mid-run (after before_agent_start already ran) still carries objective in continuation
    await harness.executeTool("goal_create", { objective: "Finish <integration> suite" });

    // Background work running -> hold continuation & show waiting status
    const held = await harness.emitAgentBeforeSettle("completed");
    expect(held).toBeUndefined();
    expect(harness.uiCalls.statuses.at(-1)?.text).toContain("waiting 1 bg");

    // Background work completes -> continuation fires atomically with XML-escaped objective
    activeBg = [];
    const continued = await harness.emitAgentBeforeSettle("completed");
    expect(continued?.continue).toBe(true);
    expect(continued?.entries).toHaveLength(1);
    expect(continued?.entries?.[0]).toMatchObject({
      type: "custom_message",
      customType: "goal-continuation",
      display: false,
    });
    const content = String((continued?.entries?.[0] as { content: string }).content);
    expect(content).toContain("<untrusted_objective>Finish &lt;integration&gt; suite</untrusted_objective>");
    expect(content).toContain("Completion audit");
  });

  it("does not auto-resume or continue a paused/blocked/usage_limited goal on regular user turns", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    await harness.runCommand("goal", "Build feature X");
    await harness.runCommand("goal", "pause");

    await harness.emitBeforeAgentStart("just asking a question");
    await harness.emitTurnStart(0, 0);
    await harness.emitTurnEnd({ turnIndex: 0, text: "here is the answer" });
    const settle = await harness.emitAgentBeforeSettle("completed");

    expect(settle).toBeUndefined();
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("paused");
  });
});

describe("abort, error classification, 3-turn guards, and session lifecycle", () => {
  it("transitions active goal to paused on abort in turn_end or agent_settled", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    await harness.runCommand("goal", "Long refactor");
    await harness.emitTurnStart(0, 0);
    await harness.emitTurnEnd({ turnIndex: 0, outcome: "aborted", text: "" });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("paused");

    // Resume, then abort before turn_end fires (only agent_settled sees aborted: true)
    await harness.runCommand("goal", "resume");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");
    await harness.emitAgentSettled(true);
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("paused");
  });

  it("defers error transition until agent_before_settle so recovered Pi auto-retries keep the goal active, classifies exhausted errors, and never overwrites budget_limited", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await harness.runCommand("goal", "--budget 1000 Task A");

    // Transient 429 in turn_end recovered by Pi's built-in auto-retry -> goal stays active!
    await harness.emitTurnStart(0, now);
    await harness.emitTurnEnd({
      turnIndex: 0,
      outcome: "error",
      errorMessage: "HTTP 429: rate limit exceeded",
    });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");

    await harness.emitTurnStart(1, now);
    await harness.emitTurnEnd({ turnIndex: 1, outcome: "completed", text: "recovered!" });
    const continued = await harness.emitAgentBeforeSettle("completed");
    expect(continued?.continue).toBe(true);

    // Exhausted quota error reaching agent_before_settle(error) -> usage_limited
    await harness.emitTurnStart(2, now);
    await harness.emitTurnEnd({
      turnIndex: 2,
      outcome: "error",
      errorMessage: "API quota reached for project",
    });
    await harness.emitAgentBeforeSettle("error");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("usage_limited");

    // Exhausted non-quota error -> blocked
    await harness.runCommand("goal", "resume");
    await harness.emitTurnStart(3, now);
    await harness.emitTurnEnd({
      turnIndex: 3,
      outcome: "error",
      errorMessage: "Model provider returned 500 internal server error",
    });
    await harness.emitAgentBeforeSettle("error");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("blocked");

    // Terminal budget_limited is NOT overwritten by a later 429 error on wrap-up
    await harness.runCommand("goal", "resume");
    await harness.emitTurnStart(4, now);
    await harness.emitTurnEnd({
      turnIndex: 4,
      outcome: "completed",
      text: "hit cap",
      usage: { input: 900, output: 200 },
    });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("budget_limited");
    await harness.emitTurnStart(5, now);
    await harness.emitTurnEnd({
      turnIndex: 5,
      outcome: "error",
      errorMessage: "HTTP 429 rate limit",
    });
    await harness.emitAgentBeforeSettle("error");
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("budget_limited");
  });

  it("transitions to blocked after 3 consecutive turns with tool failures and no tool success, resetting on any success or resume", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    await harness.runCommand("goal", "Fix flaky build");

    for (let i = 0; i < 2; i++) {
      await harness.emitTurnStart(i, 0);
      await harness.emitToolExecutionEnd("bash", true, `f-${i}`);
      await harness.emitTurnEnd({ turnIndex: i, text: "failed" });
    }
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");

    // Mixed failure + success resets streak
    await harness.emitTurnStart(2, 0);
    await harness.emitToolExecutionEnd("bash", true, "f-2");
    await harness.emitToolExecutionEnd("read", false, "s-2");
    await harness.emitTurnEnd({ turnIndex: 2, text: "read file" });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");

    // 3 consecutive failing turns -> blocked
    for (let i = 3; i < 6; i++) {
      await harness.emitTurnStart(i, 0);
      await harness.emitToolExecutionEnd("bash", true, `f-${i}`);
      await harness.emitTurnEnd({ turnIndex: i, text: "still failing" });
    }
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("blocked");
    expect(await harness.emitAgentBeforeSettle("completed")).toBeUndefined();

    // Resume resets counter
    await harness.runCommand("goal", "resume");
    for (let i = 6; i < 8; i++) {
      await harness.emitTurnStart(i, 0);
      await harness.emitToolExecutionEnd("bash", true, `f-${i}`);
      await harness.emitTurnEnd({ turnIndex: i, text: "retry" });
    }
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");
  });

  it("transitions to blocked after 3 consecutive empty automatic continuation turns, and counts string/thinking/toolCall as activity", async () => {
    const harness = createFakePiHarness();
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(harness.api);

    await harness.runCommand("goal", "Keep going");

    // Empty #1, Empty #2, then thinking resets streak
    for (const idx of [1, 2]) {
      expect((await harness.emitAgentBeforeSettle("completed"))?.continue).toBe(true);
      await harness.emitTurnStart(idx, 0);
      await harness.emitTurnEnd({ turnIndex: idx, text: "   " });
    }
    expect((await harness.emitAgentBeforeSettle("completed"))?.continue).toBe(true);
    await harness.emitTurnStart(3, 0);
    await harness.emitTurnEnd({ turnIndex: 3, thinking: "analyzing next step" });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");

    // String content and toolCall block also count as activity
    expect((await harness.emitAgentBeforeSettle("completed"))?.continue).toBe(true);
    await harness.emitTurnStart(4, 0);
    await harness.emitTurnEnd({ turnIndex: 4, rawContent: "plain string reply" });
    expect((await harness.emitAgentBeforeSettle("completed"))?.continue).toBe(true);
    await harness.emitTurnStart(5, 0);
    await harness.emitTurnEnd({ turnIndex: 5, toolCall: { id: "c1", name: "read" } });
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("active");

    // 3 consecutive truly empty continuation turns -> blocked
    for (const idx of [6, 7, 8]) {
      expect((await harness.emitAgentBeforeSettle("completed"))?.continue).toBe(true);
      await harness.emitTurnStart(idx, 0);
      await harness.emitTurnEnd({ turnIndex: idx, text: "" });
    }
    expect((await harness.executeTool("goal_get", {})).details.goal.status).toBe("blocked");
    expect(await harness.emitAgentBeforeSettle("completed")).toBeUndefined();
  });

  it("reconstructs state from branch (ignoring corrupted/legacy entries and respecting clear) without auto-starting a turn, and ignores dialog resolutions after session_shutdown", async () => {
    const h1 = createFakePiHarness({ idle: true });
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => 1_700_000_000_000,
    })(h1.api);

    await h1.runCommand("goal", "--budget 25k Persist me");
    const savedBranch = [
      // Pre-rewrite legacy/corrupted goal entries must be safely ignored
      { type: "custom", id: "legacy-1", parentId: null, timestamp: "1970-01-01T00:00:00Z", customType: "goal", data: { status: "active", runs: 2 } },
      { type: "custom", id: "corrupt-1", parentId: "legacy-1", timestamp: "1970-01-01T00:00:00Z", customType: "goal", data: { goal: { bad: true } } },
      ...h1.getBranch(),
    ];
    await h1.emitSessionShutdown("resume");

    // Restore on session_start(resume) without auto-triggering a turn
    const h2 = createFakePiHarness({ idle: true, initialBranch: savedBranch });
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => 1_700_000_010_000,
    })(h2.api);
    await h2.emitSessionStart("resume");

    expect(h2.sentMessages).toHaveLength(0);
    expect((await h2.executeTool("goal_get", {})).details.goal).toMatchObject({
      objective: "Persist me",
      status: "active",
      tokenBudget: 25_000,
    });
    expect(h2.uiCalls.statuses.at(-1)?.text).toContain("active");

    // Fork restore also does not auto-trigger a turn
    const h3 = createFakePiHarness({ idle: true, initialBranch: savedBranch });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(h3.api);
    await h3.emitSessionStart("fork");
    expect(h3.sentMessages).toHaveLength(0);

    // Reload after /goal clear restores null
    await h2.runCommand("goal", "clear");
    const clearedBranch = h2.getBranch();
    const hCleared = createFakePiHarness({ idle: true, initialBranch: clearedBranch });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(hCleared.api);
    await hCleared.emitSessionStart("reload");
    expect((await hCleared.executeTool("goal_get", {})).details.goal).toBeNull();

    // Navigating session_tree to a branch without a goal clears active state & status badge
    await h2.runCommand("goal", "Branch goal");
    h2.setBranch([]);
    await h2.emitSessionTree("leaf-2", "leaf-1");
    expect((await h2.executeTool("goal_get", {})).details.goal).toBeNull();
    expect(h2.uiCalls.statuses.at(-1)).toEqual({ key: "goal", text: undefined });

    // In-flight confirm resolving AFTER session_shutdown must NOT touch invalidated ctx or throw
    const hShutConfirm = createFakePiHarness({ mode: "tui", hasUI: true });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(hShutConfirm.api);
    await hShutConfirm.runCommand("goal", "Initial");
    let resolveConfirm!: (value: boolean) => void;
    hShutConfirm.setConfirmHandler(
      () => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );
    const pendingCreate = hShutConfirm.runCommand("goal", "Replacement");
    await hShutConfirm.emitSessionShutdown("reload");
    resolveConfirm(true);
    await expect(pendingCreate).resolves.toBeUndefined();

    // In-flight editor resolving AFTER session_shutdown must NOT dereference null currentGoal or throw
    const hShutEdit = createFakePiHarness({ mode: "tui", hasUI: true });
    createGoalExtension({ isSubagentChild: false, runningBackgroundWork: noBg })(hShutEdit.api);
    await hShutEdit.runCommand("goal", "Editable");
    let resolveEditor!: (value: string | undefined) => void;
    hShutEdit.setEditorHandler(
      () => new Promise<string | undefined>((resolve) => { resolveEditor = resolve; }),
    );
    const pendingEdit = hShutEdit.runCommand("goal", "edit");
    await hShutEdit.emitSessionShutdown("quit");
    resolveEditor("Updated after shutdown");
    await expect(pendingEdit).resolves.toBeUndefined();
  });

  it("flushes elapsed time inside goal_update and accounts final-turn tokens after mid-turn goal_create/goal_update", async () => {
    let now = 1_700_000_000_000;
    const harness = createFakePiHarness();
    createGoalExtension({
      isSubagentChild: false,
      runningBackgroundWork: noBg,
      clock: () => now,
    })(harness.api);

    await harness.emitTurnStart(0, now);
    await harness.executeTool("goal_create", { objective: "Quick fix", token_budget: 5_000 });
    now += 20_000;
    const completed = await harness.executeTool("goal_update", { status: "complete" });
    expect(completed.details.goal.timeUsedSeconds).toBe(20);
    expect(completed.details.completionBudgetReport).toContain("timeUsedSeconds=20");

    // turn_end arrives after goal_update: accounts final turn tokens (input + output, ignoring cacheRead) without double-counting elapsed time
    now += 5_000;
    await harness.emitTurnEnd({
      turnIndex: 0,
      text: "All done",
      usage: { input: 600, cacheRead: 100, output: 150 },
    });
    const finalState = (await harness.executeTool("goal_get", {})).details.goal;
    expect(finalState.status).toBe("complete");
    expect(finalState.tokensUsed).toBe(750);
    expect(finalState.timeUsedSeconds).toBe(20);
  });
});
