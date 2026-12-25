import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  AgentSettledEvent,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolExecutionEndEvent,
  TurnEndEvent,
  TurnEndEventResult,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runningBackgroundWork, type BackgroundWorkItem } from "../shared/background-work.js";
import { formatGoalSummary, GOAL_USAGE, parseGoalCommandArgs } from "./commands.js";
import {
  renderBudgetLimitPrompt,
  renderCompletionBudgetReport,
  renderContinuationPrompt,
  renderGoalObjectiveSection,
  renderGoalStartPrompt,
  renderObjectiveUpdatedPrompt,
} from "./prompts.js";
import {
  applyModelStatusUpdate,
  applyTurnAccounting,
  assertNoUnknownKeys,
  computeTokenDelta,
  CONSECUTIVE_EMPTY_LIMIT,
  CONSECUTIVE_FAILURE_LIMIT,
  createNewGoal,
  formatStatusBadge,
  GOAL_ENTRY_TYPE,
  isBudgetExhausted,
  isModelGoalStatus,
  isTerminalStatus,
  isUsageLimitError,
  reconstructGoalFromBranch,
  remainingTokensFor,
  validateObjective,
  type GoalEntryRecord,
  type GoalStatus,
  type GoalToolPayload,
  type SessionGoal,
  type UsageLike,
} from "./state.js";

export interface GoalExtensionDeps {
  clock?: () => number;
  runningBackgroundWork?: (sessionId: string, sessionFile?: string) => BackgroundWorkItem[];
  isSubagentChild?: boolean;
}

const GoalGetParameters = Type.Object({}, { additionalProperties: false });

const GoalCreateParameters = Type.Object(
  {
    objective: Type.String({
      description: "Non-empty session goal objective (at most 4,000 characters).",
    }),
    token_budget: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "Optional positive integer token budget for this session goal.",
      }),
    ),
  },
  { additionalProperties: false },
);

const GoalUpdateParameters = Type.Object(
  {
    status: Type.Union(
      [Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused")],
      {
        description: "Target status: complete, blocked, or paused.",
      },
    ),
  },
  { additionalProperties: false },
);

function buildPayload(
  goal: SessionGoal | null,
  includeCompletionReport = false,
): GoalToolPayload {
  return {
    goal: goal ? { ...goal } : null,
    remainingTokens: remainingTokensFor(goal),
    completionBudgetReport:
      includeCompletionReport && goal ? renderCompletionBudgetReport(goal) : null,
  };
}

function toolResult(payload: GoalToolPayload) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
  };
}

interface AssistantLikeMessage {
  role?: string;
  content?: unknown;
  usage?: UsageLike;
  errorMessage?: string;
}

function hasAssistantActivity(message: AssistantLikeMessage | undefined): boolean {
  if (!message || message.role !== "assistant") return false;
  if (typeof message.content === "string") return message.content.trim().length > 0;
  if (!Array.isArray(message.content)) return false;
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue;
    const block = part as { type?: string; text?: string; thinking?: string };
    if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
      return true;
    }
    if (
      block.type === "thinking" &&
      typeof block.thinking === "string" &&
      block.thinking.trim().length > 0
    ) {
      return true;
    }
    if (block.type === "toolCall") {
      return true;
    }
  }
  return false;
}

export function createGoalExtension(deps: GoalExtensionDeps = {}) {
  return function goalExtension(pi: ExtensionAPI): void {
    const isChild = deps.isSubagentChild ?? process.env.PI_SUBAGENT_CHILD === "1";
    if (isChild) return;

    const clock = deps.clock ?? Date.now;
    const getRunningBackgroundWork = deps.runningBackgroundWork ?? runningBackgroundWork;

    let currentGoal: SessionGoal | null = null;
    let isShutDown = false;
    let activeTurnStartedAtMs: number | null = null;
    let activeTurnGoalId: string | null = null;
    let lastTurnErrorMessage: string | undefined;
    let consecutiveExecFailures = 0;
    let consecutiveEmptyTurns = 0;
    let inAutomaticContinuation = false;
    let turnHadToolSuccess = false;
    let turnHadToolFailure = false;

    const nowSeconds = () => Math.floor(clock() / 1_000);

    const resetRuntimeCounters = () => {
      activeTurnStartedAtMs = null;
      activeTurnGoalId = null;
      lastTurnErrorMessage = undefined;
      consecutiveExecFailures = 0;
      consecutiveEmptyTurns = 0;
      inAutomaticContinuation = false;
      turnHadToolSuccess = false;
      turnHadToolFailure = false;
    };

    const persistGoal = (goal: SessionGoal | null, ctx: ExtensionContext) => {
      currentGoal = goal ? { ...goal } : null;
      const record: GoalEntryRecord = { goal: currentGoal ? { ...currentGoal } : null };
      pi.appendEntry(GOAL_ENTRY_TYPE, record);
      ctx.ui.setStatus("goal", formatStatusBadge(currentGoal));
    };

    const transitionGoal = (status: GoalStatus, ctx: ExtensionContext) => {
      if (!currentGoal) return;
      persistGoal({ ...currentGoal, status, updatedAt: nowSeconds() }, ctx);
    };

    const syncFromBranch = (ctx: ExtensionContext) => {
      isShutDown = false;
      resetRuntimeCounters();
      currentGoal = reconstructGoalFromBranch(ctx.sessionManager.getBranch());
      ctx.ui.setStatus("goal", formatStatusBadge(currentGoal));
    };

    const triggerIdleGoalTurn = async (
      customType: string,
      content: string,
      ctx: ExtensionCommandContext,
    ) => {
      pi.sendMessage({ customType, content, display: false }, { triggerTurn: true });
      // In print/json modes, runPrintMode exits as soon as the slash command returns unless we wait.
      if (ctx.mode === "print" || ctx.mode === "json") {
        await ctx.waitForIdle();
      }
    };

    const handleGoalCommand = async (rawArgs: string, ctx: ExtensionCommandContext) => {
      let parsed;
      try {
        parsed = parseGoalCommandArgs(rawArgs);
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        return;
      }

      switch (parsed.kind) {
        case "status": {
          if (!currentGoal) {
            ctx.ui.notify(GOAL_USAGE, "info");
          } else {
            ctx.ui.notify(formatGoalSummary(currentGoal), "info");
          }
          return;
        }

        case "clear": {
          if (!currentGoal) {
            ctx.ui.notify("No session goal is set.", "info");
            return;
          }
          resetRuntimeCounters();
          persistGoal(null, ctx);
          ctx.ui.notify("Session goal cleared.", "info");
          return;
        }

        case "pause": {
          if (!currentGoal) {
            ctx.ui.notify("No session goal is set.", "warning");
            return;
          }
          if (currentGoal.status === "paused") {
            ctx.ui.notify("Session goal is already paused.", "info");
            return;
          }
          if (isTerminalStatus(currentGoal.status)) {
            ctx.ui.notify(
              `Cannot pause a goal in terminal status "${currentGoal.status}".`,
              "warning",
            );
            return;
          }
          inAutomaticContinuation = false;
          transitionGoal("paused", ctx);
          ctx.ui.notify("Session goal paused. Run /goal resume to continue.", "info");
          return;
        }

        case "resume": {
          if (!currentGoal) {
            ctx.ui.notify("No session goal is set.", "warning");
            return;
          }
          if (currentGoal.status === "complete") {
            ctx.ui.notify(
              "Session goal is already complete. Use /goal edit or /goal <objective>.",
              "warning",
            );
            return;
          }
          if (isBudgetExhausted(currentGoal)) {
            if (currentGoal.status !== "budget_limited") {
              transitionGoal("budget_limited", ctx);
            }
            ctx.ui.notify(
              `Session goal has exhausted its token budget (${currentGoal.tokensUsed}/${currentGoal.tokenBudget}) and remains budget_limited.`,
              "warning",
            );
            return;
          }
          if (currentGoal.status === "active") {
            ctx.ui.notify("Session goal is already active.", "info");
            return;
          }
          resetRuntimeCounters();
          transitionGoal("active", ctx);
          ctx.ui.notify("Session goal resumed.", "info");
          if (ctx.isIdle() && currentGoal) {
            await triggerIdleGoalTurn(
              "goal-continuation",
              renderContinuationPrompt(currentGoal),
              ctx,
            );
          }
          return;
        }

        case "edit": {
          if (!currentGoal) {
            ctx.ui.notify("No session goal is set to edit.", "warning");
            return;
          }
          const expectedGoalId = currentGoal.goalId;
          let nextRaw: string | undefined = parsed.inlineObjective;
          if (nextRaw === undefined) {
            if (!ctx.hasUI) {
              ctx.ui.notify("Usage: /goal edit <new objective>", "error");
              return;
            }
            nextRaw = await ctx.ui.editor("Edit goal", currentGoal.objective);
            if (isShutDown) return;
            if (nextRaw === undefined) return;
            if (!currentGoal || currentGoal.goalId !== expectedGoalId) {
              ctx.ui.notify("Session goal changed while editor was open; edit cancelled.", "warning");
              return;
            }
          }
          let validated: string;
          try {
            validated = validateObjective(nextRaw);
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
            return;
          }
          let nextStatus: GoalStatus = currentGoal.status;
          if (currentGoal.status === "complete") {
            if (isBudgetExhausted(currentGoal)) {
              nextStatus = "budget_limited";
            } else {
              nextStatus = "active";
              consecutiveExecFailures = 0;
              consecutiveEmptyTurns = 0;
              inAutomaticContinuation = false;
            }
          }
          const edited: SessionGoal = {
            ...currentGoal,
            objective: validated,
            status: nextStatus,
            updatedAt: nowSeconds(),
          };
          persistGoal(edited, ctx);
          if (nextStatus === "budget_limited") {
            ctx.ui.notify(
              "Session goal objective updated, but its token budget is already exhausted (status: budget_limited).",
              "warning",
            );
          } else {
            ctx.ui.notify("Session goal updated.", "info");
          }
          if (edited.status === "active" && !ctx.isIdle()) {
            pi.sendMessage(
              {
                customType: "goal-objective-updated",
                content: renderObjectiveUpdatedPrompt(edited),
                display: false,
              },
              { deliverAs: "steer", triggerTurn: true },
            );
          }
          return;
        }

        case "create": {
          if (currentGoal && currentGoal.status !== "complete" && ctx.hasUI) {
            const confirmed = await ctx.ui.confirm(
              "Replace goal?",
              `Replace the current ${currentGoal.status} goal ("${currentGoal.objective}") with the new objective?`,
            );
            if (isShutDown) return;
            if (!confirmed) {
              ctx.ui.notify("Kept existing session goal.", "info");
              return;
            }
          }
          resetRuntimeCounters();
          const created = createNewGoal(parsed.objective, parsed.tokenBudget, clock());
          persistGoal(created, ctx);
          ctx.ui.notify("Session goal started.", "info");
          if (ctx.isIdle()) {
            await triggerIdleGoalTurn("goal-start", renderGoalStartPrompt(created), ctx);
          } else {
            pi.sendMessage(
              {
                customType: "goal-objective-updated",
                content: renderObjectiveUpdatedPrompt(created),
                display: false,
              },
              { deliverAs: "steer", triggerTurn: true },
            );
          }
          return;
        }
      }
    };

    pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
      syncFromBranch(ctx);
    });

    pi.on("session_tree", (_event: SessionTreeEvent, ctx: ExtensionContext) => {
      syncFromBranch(ctx);
    });

    pi.on("session_shutdown", (_event: SessionShutdownEvent) => {
      isShutDown = true;
      currentGoal = null;
      resetRuntimeCounters();
    });

    pi.on("before_agent_start", (event: BeforeAgentStartEvent) => {
      if (currentGoal?.status === "active") {
        event.systemPromptOptions.sections["goal_objective"] = renderGoalObjectiveSection(currentGoal);
      }
    });

    pi.on("turn_start", (_event: TurnStartEvent) => {
      turnHadToolSuccess = false;
      turnHadToolFailure = false;
      if (currentGoal?.status === "active") {
        activeTurnStartedAtMs = clock();
        activeTurnGoalId = currentGoal.goalId;
      } else {
        activeTurnStartedAtMs = null;
        activeTurnGoalId = null;
      }
    });

    pi.on("tool_execution_end", (event: ToolExecutionEndEvent) => {
      if (event.isError) {
        turnHadToolFailure = true;
      } else {
        turnHadToolSuccess = true;
      }
    });

    pi.on("turn_end", (event: TurnEndEvent, ctx: ExtensionContext): TurnEndEventResult | undefined => {
      const startedAt = activeTurnStartedAtMs;
      const turnGoalId = activeTurnGoalId;
      activeTurnStartedAtMs = null;
      activeTurnGoalId = null;
      const wasAutoContinuation = inAutomaticContinuation;
      inAutomaticContinuation = false;

      if (!currentGoal) return undefined;

      const msg = event.message as AssistantLikeMessage | undefined;

      // Only bill turns that belonged to this goalId (prevents charging an old in-flight turn to a newly replaced goal).
      if (turnGoalId === currentGoal.goalId) {
        const tokenDelta = msg?.role === "assistant" ? computeTokenDelta(msg.usage) : 0;
        const elapsedSeconds =
          startedAt !== null ? Math.max(0, Math.floor((clock() - startedAt) / 1_000)) : 0;

        if (tokenDelta > 0 || elapsedSeconds > 0) {
          const { goal: updated, hitBudgetLimit } = applyTurnAccounting(
            currentGoal,
            tokenDelta,
            elapsedSeconds,
            clock(),
          );
          persistGoal(updated, ctx);
          if (hitBudgetLimit) {
            ctx.ui.notify(
              `Session goal reached its token budget (${updated.tokensUsed}/${updated.tokenBudget}).`,
              "warning",
            );
            if (event.outcome === "completed" && event.toolResults.length > 0) {
              return {
                entries: [
                  {
                    type: "custom_message",
                    customType: "goal-budget-limit",
                    content: renderBudgetLimitPrompt(updated),
                    display: false,
                  },
                ],
              };
            }
          }
        }
      }

      if (event.outcome === "aborted") {
        if (currentGoal.status === "active") {
          transitionGoal("paused", ctx);
          ctx.ui.notify("Session goal paused after turn interrupt.", "info");
        }
        return undefined;
      }

      if (event.outcome === "error") {
        // Defer error status transition to agent_before_settle so Pi's built-in auto-retry
        // and overflow auto-compaction can recover transient errors before stopping the goal.
        lastTurnErrorMessage = msg?.errorMessage;
        return undefined;
      }

      lastTurnErrorMessage = undefined;
      if (currentGoal.status !== "active") return undefined;

      // 3-consecutive-turn execution failure guard
      if (turnHadToolSuccess) {
        consecutiveExecFailures = 0;
      } else if (turnHadToolFailure) {
        consecutiveExecFailures += 1;
        if (consecutiveExecFailures >= CONSECUTIVE_FAILURE_LIMIT) {
          transitionGoal("blocked", ctx);
          ctx.ui.notify(
            `Session goal marked blocked after ${CONSECUTIVE_FAILURE_LIMIT} consecutive turns of tool failures.`,
            "warning",
          );
          return undefined;
        }
      }

      // 3-consecutive-turn empty automatic continuation guard
      const hadActivity = turnHadToolSuccess || turnHadToolFailure || hasAssistantActivity(msg);
      if (wasAutoContinuation) {
        if (hadActivity) {
          consecutiveEmptyTurns = 0;
        } else {
          consecutiveEmptyTurns += 1;
          if (consecutiveEmptyTurns >= CONSECUTIVE_EMPTY_LIMIT) {
            transitionGoal("blocked", ctx);
            ctx.ui.notify(
              `Session goal marked blocked after ${CONSECUTIVE_EMPTY_LIMIT} consecutive empty continuation turns.`,
              "warning",
            );
            return undefined;
          }
        }
      } else if (hadActivity) {
        consecutiveEmptyTurns = 0;
      }

      return undefined;
    });

    pi.on(
      "agent_before_settle",
      (event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | undefined => {
        if (!currentGoal) return undefined;

        if (event.outcome === "error") {
          const errMsg = lastTurnErrorMessage;
          lastTurnErrorMessage = undefined;
          if (currentGoal.status === "active") {
            if (isUsageLimitError(errMsg)) {
              transitionGoal("usage_limited", ctx);
              ctx.ui.notify(
                "Session goal paused due to usage/rate limit (status: usage_limited).",
                "warning",
              );
            } else {
              transitionGoal("blocked", ctx);
              ctx.ui.notify("Session goal marked blocked after turn error.", "warning");
            }
          }
          return undefined;
        }

        if (event.outcome !== "completed") return undefined;
        if (currentGoal.status !== "active") return undefined;

        const running = getRunningBackgroundWork(
          ctx.sessionManager.getSessionId(),
          ctx.sessionManager.getSessionFile(),
        );
        if (running.length > 0) {
          ctx.ui.setStatus("goal", formatStatusBadge(currentGoal, running.length));
          return undefined;
        }

        inAutomaticContinuation = true;
        ctx.ui.setStatus("goal", formatStatusBadge(currentGoal, 0));
        return {
          entries: [
            {
              type: "custom_message",
              customType: "goal-continuation",
              content: renderContinuationPrompt(currentGoal),
              display: false,
            },
          ],
          continue: true,
        };
      },
    );

    pi.on("agent_settled", (event: AgentSettledEvent, ctx: ExtensionContext) => {
      activeTurnStartedAtMs = null;
      activeTurnGoalId = null;
      inAutomaticContinuation = false;
      if (event.aborted && currentGoal?.status === "active") {
        transitionGoal("paused", ctx);
        ctx.ui.notify("Session goal paused after run interrupt.", "info");
      }
    });

    pi.registerTool({
      name: "goal_get",
      label: "Get Goal",
      description: "Read the current session goal, its status, and token/time budget accounting.",
      promptSnippet: "Read the current session goal, status, and remaining token budget.",
      parameters: GoalGetParameters,
      async execute(_toolCallId, params) {
        assertNoUnknownKeys(params, [], "goal_get");
        return toolResult(buildPayload(currentGoal));
      },
    });

    pi.registerTool({
      name: "goal_create",
      label: "Create Goal",
      description:
        "Create a new active session goal when the user explicitly requests one and no unfinished goal exists.",
      promptSnippet: "Create an active session goal when explicitly requested by the user.",
      promptGuidelines: [
        "Only call goal_create when the user explicitly asks to create a session goal.",
        "If an unfinished goal already exists (any status other than complete), goal_create fails; ask the user to use /goal clear or /goal edit instead.",
      ],
      parameters: GoalCreateParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const obj = assertNoUnknownKeys(params, ["objective", "token_budget"], "goal_create");
        if (currentGoal && currentGoal.status !== "complete") {
          throw new Error(
            `An unfinished session goal already exists (status: ${currentGoal.status}). Complete or clear it before creating a new goal.`,
          );
        }
        const nowMs = clock();
        const created = createNewGoal(
          obj.objective as string,
          (obj.token_budget as number | undefined) ?? null,
          nowMs,
        );
        resetRuntimeCounters();
        activeTurnStartedAtMs = nowMs;
        activeTurnGoalId = created.goalId;
        persistGoal(created, ctx);
        return toolResult(buildPayload(currentGoal));
      },
    });

    pi.registerTool({
      name: "goal_update",
      label: "Update Goal",
      description:
        "Transition the current session goal to complete (after evidence-based completion audit), blocked (after 3 consecutive turns on the same blocker), or paused (only on explicit user request).",
      promptSnippet: "Mark the current session goal complete, blocked, or paused.",
      promptGuidelines: [
        "Only call goal_update with status 'complete' after verifying every requirement against authoritative current state.",
        "Only call goal_update with status 'blocked' after the same blocking condition has repeated for at least 3 consecutive goal turns.",
        "Only call goal_update with status 'paused' on explicit user request, never on your own initiative.",
      ],
      parameters: GoalUpdateParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const obj = assertNoUnknownKeys(params, ["status"], "goal_update");
        if (!currentGoal) {
          throw new Error("No session goal exists to update.");
        }
        if (!isModelGoalStatus(obj.status)) {
          throw new Error(
            `Invalid status "${String(obj.status)}". Model may only set status to "complete", "blocked", or "paused".`,
          );
        }
        const nowMs = clock();
        let baseGoal = currentGoal;
        if (activeTurnStartedAtMs !== null && activeTurnGoalId === currentGoal.goalId) {
          const elapsed = Math.max(0, Math.floor((nowMs - activeTurnStartedAtMs) / 1_000));
          activeTurnStartedAtMs = null;
          if (elapsed > 0) {
            baseGoal = {
              ...baseGoal,
              timeUsedSeconds: baseGoal.timeUsedSeconds + elapsed,
              updatedAt: Math.floor(nowMs / 1_000),
            };
          }
        }
        const updated = applyModelStatusUpdate(baseGoal, obj.status, nowMs);
        if (
          updated.status !== currentGoal.status ||
          updated.timeUsedSeconds !== currentGoal.timeUsedSeconds
        ) {
          inAutomaticContinuation = false;
          persistGoal(updated, ctx);
        }
        return toolResult(buildPayload(currentGoal, obj.status === "complete"));
      },
    });

    pi.registerCommand("goal", {
      description:
        "Manage the current session goal: /goal [<objective>|--budget <n> <objective>|edit|pause|resume|clear]",
      handler: handleGoalCommand,
    });
  };
}

export default createGoalExtension();
