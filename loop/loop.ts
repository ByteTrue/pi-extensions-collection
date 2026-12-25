import type {
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  formatLoopList,
  LOOP_USAGE,
  parseLoopCommandArgs,
  renderSelfPacedStartPrompt,
} from "./commands.js";
import { computeNextFireAt, describeCronSchedule, parseCron } from "./cron.js";
import {
  assertNoUnknownKeys,
  formatLoopStatusBadge,
  formatRelativeMs,
  generateJobId,
  isResidentMode,
  LOOP_ENTRY_TYPE,
  MAX_SCHEDULED_LOOPS,
  MAX_WAKEUP_DELAY_SECONDS,
  MIN_WAKEUP_DELAY_SECONDS,
  reconstructJobsFromBranch,
  RECURRING_TTL_MS,
  SCHEDULER_TICK_MS,
  validatePromptText,
  type LoopEntryRecord,
  type ScheduledLoopJob,
  type SelfPacedWakeup,
} from "./state.js";

export interface TimerHandleLike {
  unref?: () => unknown;
}

export interface LoopExtensionDeps<THandle extends TimerHandleLike = ReturnType<typeof setInterval>> {
  clock?: () => number;
  setInterval?: (callback: () => void, ms: number) => THandle;
  clearInterval?: (handle: THandle) => void;
  isSubagentChild?: boolean;
}

const CronCreateParameters = Type.Object(
  {
    cron: Type.String({
      description: "Standard 5-field local-time vixie-cron expression (minute hour dom month dow).",
    }),
    prompt: Type.String({
      description: "Prompt text to fire when the schedule matches while the session is idle.",
    }),
    recurring: Type.Optional(
      Type.Boolean({
        description: "True (default) for recurring up to 30 days; false for a one-shot job.",
      }),
    ),
  },
  { additionalProperties: false },
);

const CronListParameters = Type.Object({}, { additionalProperties: false });

const CronDeleteParameters = Type.Object(
  {
    id: Type.String({
      description: "8-character job or wakeup ID to cancel.",
    }),
  },
  { additionalProperties: false },
);

const ScheduleWakeupParameters = Type.Object(
  {
    delaySeconds: Type.Optional(
      Type.Number({
        description: "Delay in seconds until next wakeup (clamped to 60..3600). Required unless stop is true.",
      }),
    ),
    reason: Type.Optional(
      Type.String({
        description: "Short explanation of why this delay was chosen. Required unless stop is true.",
      }),
    ),
    prompt: Type.Optional(
      Type.String({
        description: "Prompt to execute on wakeup. Required unless stop is true.",
      }),
    ),
    noop: Type.Optional(
      Type.Boolean({
        description: "Set true when reporting a wakeup where nothing changed.",
      }),
    ),
    stop: Type.Optional(
      Type.Boolean({
        description: "Set true to cancel any pending self-paced wakeup and end the self-paced loop.",
      }),
    ),
  },
  { additionalProperties: false },
);

function toolResult<T>(payload: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    details: payload,
  };
}

function assertResidentSession(ctx: ExtensionContext, action: string): void {
  if (!isResidentMode(ctx.mode)) {
    throw new Error(
      `${action} is only available in resident interactive (tui) or RPC sessions, not "${ctx.mode}" mode.`,
    );
  }
}

export function createLoopExtension<THandle extends TimerHandleLike = ReturnType<typeof setInterval>>(
  deps: LoopExtensionDeps<THandle> = {},
) {
  return function loopExtension(pi: ExtensionAPI): void {
    const isChild = deps.isSubagentChild ?? process.env.PI_SUBAGENT_CHILD === "1";
    if (isChild) return;

    const clock = deps.clock ?? Date.now;
    const setIntervalFn =
      deps.setInterval ?? (globalThis.setInterval as unknown as (cb: () => void, ms: number) => THandle);
    const clearIntervalFn =
      deps.clearInterval ?? (globalThis.clearInterval as unknown as (h: THandle) => void);

    const jobs = new Map<string, ScheduledLoopJob>();
    let pendingWakeup: SelfPacedWakeup | null = null;
    let selfPacedActive = false;
    let selfPacedExpiresAt: number | null = null;
    let isShutDown = false;
    let liveCtx: ExtensionContext | null = null;
    let timerHandle: THandle | null = null;

    const allIds = () => {
      const ids = new Set<string>(jobs.keys());
      if (pendingWakeup) ids.add(pendingWakeup.id);
      return ids;
    };

    const stopTimer = () => {
      if (timerHandle !== null) {
        clearIntervalFn(timerHandle);
        timerHandle = null;
      }
    };

    const syncTimer = () => {
      const hasWork = jobs.size > 0 || pendingWakeup !== null;
      if (!isShutDown && liveCtx && isResidentMode(liveCtx.mode) && hasWork) {
        if (timerHandle === null) {
          timerHandle = setIntervalFn(onTick, SCHEDULER_TICK_MS);
          timerHandle.unref?.();
        }
      } else {
        stopTimer();
      }
    };

    const updateStatus = (ctx: ExtensionContext) => {
      ctx.ui.setStatus("loop", formatLoopStatusBadge([...jobs.values()], pendingWakeup, clock()));
      syncTimer();
    };

    const persistJobs = (ctx: ExtensionContext) => {
      const record: LoopEntryRecord = { jobs: [...jobs.values()].map((j) => ({ ...j })) };
      pi.appendEntry(LOOP_ENTRY_TYPE, record);
      updateStatus(ctx);
    };

    const onTick = () => {
      if (isShutDown || !liveCtx || !isResidentMode(liveCtx.mode)) {
        stopTimer();
        return;
      }
      if (!liveCtx.isIdle() || liveCtx.hasPendingMessages()) {
        return;
      }

      const nowMs = clock();

      // Pick the single earliest due item (no catch-up: fires at most one turn per idle tick).
      let dueJob: ScheduledLoopJob | null = null;
      for (const job of jobs.values()) {
        if (job.nextFireAt <= nowMs) {
          if (!dueJob || job.nextFireAt < dueJob.nextFireAt) {
            dueJob = job;
          }
        }
      }
      const dueWakeup =
        pendingWakeup && pendingWakeup.scheduledFor <= nowMs ? pendingWakeup : null;

      if (!dueJob && !dueWakeup) {
        // Refresh countdown in status bar when tasks exist.
        liveCtx.ui.setStatus("loop", formatLoopStatusBadge([...jobs.values()], pendingWakeup, nowMs));
        return;
      }

      const fireWakeupFirst =
        dueWakeup !== null && (dueJob === null || dueWakeup.scheduledFor <= dueJob.nextFireAt);

      if (fireWakeupFirst && dueWakeup) {
        pendingWakeup = null;
        const expired = nowMs >= dueWakeup.expiresAt;
        if (expired) {
          selfPacedActive = false;
          selfPacedExpiresAt = null;
          liveCtx.ui.notify(
            `Self-paced wakeup ${dueWakeup.id} reached its 30-day limit and ran its final iteration.`,
            "info",
          );
        }
        updateStatus(liveCtx);
        pi.sendMessage(
          {
            customType: "loop-tick",
            content: `[loop wakeup ${dueWakeup.id}] ${dueWakeup.prompt}`,
            display: true,
          },
          { triggerTurn: true },
        );
        return;
      }

      if (dueJob) {
        const ctx = liveCtx;
        const expired = dueJob.expiresAt !== null && nowMs >= dueJob.expiresAt;
        if (!dueJob.recurring || expired) {
          jobs.delete(dueJob.id);
          persistJobs(ctx);
          if (expired) {
            ctx.ui.notify(
              `Scheduled loop ${dueJob.id} reached its 30-day limit and ran its final iteration.`,
              "info",
            );
          }
        } else {
          const parsed = parseCron(dueJob.cron);
          const updated: ScheduledLoopJob = {
            ...dueJob,
            lastFiredAt: nowMs,
            nextFireAt: computeNextFireAt(parsed, dueJob.id, nowMs, true),
          };
          jobs.set(updated.id, updated);
          persistJobs(ctx);
        }

        pi.sendMessage(
          {
            customType: "loop-tick",
            content: `[loop ${dueJob.id}] ${dueJob.prompt}`,
            display: true,
          },
          { triggerTurn: true },
        );
      }
    };

    const restoreFromBranch = (ctx: ExtensionContext) => {
      isShutDown = false;
      liveCtx = ctx;
      jobs.clear();
      pendingWakeup = null;
      selfPacedActive = false;
      selfPacedExpiresAt = null;

      const nowMs = clock();
      const stored = reconstructJobsFromBranch(ctx.sessionManager.getBranch());
      for (const job of stored) {
        if (jobs.size >= MAX_SCHEDULED_LOOPS) break;
        if (!job.recurring) {
          // Drop past one-shots; keep future one-shots without catch-up.
          if (job.nextFireAt <= nowMs) continue;
          jobs.set(job.id, { ...job });
          continue;
        }
        // Drop expired recurring jobs; recompute next fire in the future (no catch-up).
        if (job.expiresAt !== null && job.expiresAt <= nowMs) continue;
        try {
          const parsed = parseCron(job.cron);
          const nextFireAt = computeNextFireAt(parsed, job.id, nowMs, true);
          jobs.set(job.id, { ...job, nextFireAt });
        } catch {
          // Ignore malformed persisted cron expressions.
        }
      }
      updateStatus(ctx);
    };

    const createCronJob = (
      cronExpr: string,
      promptRaw: unknown,
      recurring: boolean,
      ctx: ExtensionContext,
    ) => {
      liveCtx = ctx;
      const parsed = parseCron(cronExpr);
      const prompt = validatePromptText(promptRaw, "prompt");

      if (jobs.size >= MAX_SCHEDULED_LOOPS) {
        throw new Error(
          `Session limit of ${MAX_SCHEDULED_LOOPS} scheduled loops reached. Delete an existing job with cron_delete before creating another.`,
        );
      }

      const nowMs = clock();
      const id = generateJobId(allIds());
      const humanSchedule = describeCronSchedule(parsed.normalized);
      const nextFireAt = computeNextFireAt(parsed, id, nowMs, recurring);

      const otherOneShots = !recurring
        ? [...jobs.values()]
            .filter((j) => !j.recurring)
            .slice(0, 10)
            .map((j) => ({ id: j.id, humanSchedule: j.humanSchedule, prompt: j.prompt }))
        : undefined;

      const job: ScheduledLoopJob = {
        id,
        cron: parsed.normalized,
        humanSchedule,
        prompt,
        recurring,
        createdAt: nowMs,
        expiresAt: recurring ? nowMs + RECURRING_TTL_MS : null,
        nextFireAt,
        lastFiredAt: null,
      };
      jobs.set(id, job);
      persistJobs(ctx);
      return { job, otherOneShots };
    };

    const stopById = (id: string, ctx: ExtensionContext): { endedLoopWakeup?: true } => {
      liveCtx = ctx;
      if (pendingWakeup && pendingWakeup.id === id) {
        pendingWakeup = null;
        selfPacedActive = false;
        selfPacedExpiresAt = null;
        updateStatus(ctx);
        return { endedLoopWakeup: true };
      }
      if (!jobs.has(id)) {
        throw new Error(`Scheduled loop "${id}" not found.`);
      }
      jobs.delete(id);
      persistJobs(ctx);
      return {};
    };

    const stopAll = (ctx: ExtensionContext): number => {
      liveCtx = ctx;
      const count = jobs.size + (pendingWakeup ? 1 : 0);
      const hadJobs = jobs.size > 0;
      jobs.clear();
      pendingWakeup = null;
      selfPacedActive = false;
      selfPacedExpiresAt = null;
      if (hadJobs) {
        persistJobs(ctx);
      } else {
        updateStatus(ctx);
      }
      return count;
    };

    const handleLoopCommand = async (rawArgs: string, ctx: ExtensionCommandContext) => {
      if (!isResidentMode(ctx.mode)) {
        ctx.ui.notify(
          `/loop is only available in resident interactive (tui) or RPC sessions, not "${ctx.mode}" mode.`,
          "error",
        );
        return;
      }
      liveCtx = ctx;

      let parsed;
      try {
        parsed = parseLoopCommandArgs(rawArgs);
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        return;
      }

      switch (parsed.kind) {
        case "list": {
          ctx.ui.notify(formatLoopList([...jobs.values()], pendingWakeup, clock()), "info");
          return;
        }

        case "stop": {
          if (parsed.target === "all") {
            const count = stopAll(ctx);
            ctx.ui.notify(
              count > 0 ? `Stopped ${count} scheduled loop(s).` : "No scheduled loops to stop.",
              "info",
            );
            return;
          }
          try {
            stopById(parsed.target, ctx);
            ctx.ui.notify(`Stopped scheduled loop ${parsed.target}.`, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "manage": {
          if (jobs.size === 0 && !pendingWakeup) {
            ctx.ui.notify(LOOP_USAGE, "info");
            return;
          }
          if (!ctx.hasUI) {
            ctx.ui.notify(formatLoopList([...jobs.values()], pendingWakeup, clock()), "info");
            return;
          }
          const nowMs = clock();
          const optionToId = new Map<string, string>();
          const choices: string[] = [];
          for (const job of jobs.values()) {
            const nextIn = formatRelativeMs(Math.max(0, job.nextFireAt - nowMs));
            const label = `Stop ${job.id} · ${job.humanSchedule} (next ${nextIn}): ${job.prompt}`;
            optionToId.set(label, job.id);
            choices.push(label);
          }
          if (pendingWakeup) {
            const nextIn = formatRelativeMs(Math.max(0, pendingWakeup.scheduledFor - nowMs));
            const label = `Stop ${pendingWakeup.id} · self-paced (next ${nextIn}): ${pendingWakeup.prompt}`;
            optionToId.set(label, pendingWakeup.id);
            choices.push(label);
          }
          const stopAllLabel = `Stop all (${choices.length})`;
          choices.push(stopAllLabel);

          const selected = await ctx.ui.select("Scheduled loops (select to stop)", choices);
          if (isShutDown || selected === undefined) return;
          if (selected === stopAllLabel) {
            const count = stopAll(ctx);
            ctx.ui.notify(`Stopped ${count} scheduled loop(s).`, "info");
            return;
          }
          const targetId = optionToId.get(selected);
          if (!targetId) return;
          try {
            stopById(targetId, ctx);
            ctx.ui.notify(`Stopped scheduled loop ${targetId}.`, "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
          }
          return;
        }

        case "fixed": {
          try {
            const { job } = createCronJob(parsed.interval.cron, parsed.prompt, true, ctx);
            const nextIn = formatRelativeMs(Math.max(0, job.nextFireAt - clock()));
            const lines = [
              `Scheduled loop ${job.id}: ${job.humanSchedule} (${job.cron}), next fire in ${nextIn}.`,
            ];
            if (parsed.interval.roundedNote) lines.push(parsed.interval.roundedNote);
            ctx.ui.notify(lines.join(" "), "info");
          } catch (err) {
            ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
          }
          return;
        }

        case "self-paced": {
          const nowMs = clock();
          selfPacedActive = true;
          selfPacedExpiresAt = nowMs + RECURRING_TTL_MS;
          pendingWakeup = null;
          updateStatus(ctx);
          ctx.ui.notify("Started self-paced /loop.", "info");
          pi.sendMessage(
            {
              customType: "loop-self-paced-start",
              content: renderSelfPacedStartPrompt(parsed.prompt),
              display: true,
            },
            ctx.isIdle()
              ? { triggerTurn: true }
              : { deliverAs: "followUp", triggerTurn: true },
          );
          return;
        }
      }
    };

    pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) => {
      if (event.reason === "fork" || event.reason === "new") {
        isShutDown = false;
        liveCtx = ctx;
        jobs.clear();
        pendingWakeup = null;
        selfPacedActive = false;
        selfPacedExpiresAt = null;
        updateStatus(ctx);
        return;
      }
      restoreFromBranch(ctx);
    });

    pi.on("session_tree", (_event: SessionTreeEvent, ctx: ExtensionContext) => {
      restoreFromBranch(ctx);
    });

    pi.on("session_shutdown", (_event: SessionShutdownEvent) => {
      isShutDown = true;
      liveCtx = null;
      jobs.clear();
      pendingWakeup = null;
      selfPacedActive = false;
      selfPacedExpiresAt = null;
      stopTimer();
    });

    pi.on("agent_settled", (_event: AgentSettledEvent, ctx: ExtensionContext) => {
      if (isShutDown) return;
      liveCtx = ctx;
      onTick();
    });

    pi.registerTool({
      name: "cron_create",
      label: "Create Scheduled Loop",
      description:
        "Schedule a session-scoped recurring or one-shot prompt using a 5-field local-time cron expression.",
      promptSnippet: "Create a session-scoped recurring or one-shot cron prompt.",
      parameters: CronCreateParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const obj = assertNoUnknownKeys(params, ["cron", "prompt", "recurring"], "cron_create");
        assertResidentSession(ctx, "cron_create");
        const recurring = obj.recurring === undefined ? true : Boolean(obj.recurring);
        const { job, otherOneShots } = createCronJob(
          obj.cron as string,
          obj.prompt,
          recurring,
          ctx,
        );
        return toolResult({
          id: job.id,
          humanSchedule: job.humanSchedule,
          recurring: job.recurring,
          nextFireAt: job.nextFireAt,
          ...(recurring ? { maxAgeMs: RECURRING_TTL_MS } : { otherOneShots }),
        });
      },
    });

    pi.registerTool({
      name: "cron_list",
      label: "List Scheduled Loops",
      description: "List all active session-scoped cron jobs and any pending self-paced wakeup.",
      promptSnippet: "List scheduled loops and pending self-paced wakeups in this session.",
      parameters: CronListParameters,
      async execute(_toolCallId, params) {
        assertNoUnknownKeys(params, [], "cron_list");
        const nowMs = clock();
        const list = [...jobs.values()].map((j) => ({
          id: j.id,
          cron: j.cron,
          humanSchedule: j.humanSchedule,
          prompt: j.prompt,
          recurring: j.recurring,
          nextFireAt: Math.max(nowMs, j.nextFireAt),
        }));
        if (pendingWakeup) {
          list.push({
            id: pendingWakeup.id,
            cron: "self-paced",
            humanSchedule: `Self-paced wakeup (${pendingWakeup.clampedDelaySeconds}s): ${pendingWakeup.reason}`,
            prompt: pendingWakeup.prompt,
            recurring: false,
            nextFireAt: Math.max(nowMs, pendingWakeup.scheduledFor),
          });
        }
        return toolResult({ jobs: list });
      },
    });

    pi.registerTool({
      name: "cron_delete",
      label: "Delete Scheduled Loop",
      description: "Cancel a scheduled cron job or pending self-paced wakeup by its 8-character ID.",
      promptSnippet: "Cancel a scheduled loop or self-paced wakeup by ID.",
      parameters: CronDeleteParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const obj = assertNoUnknownKeys(params, ["id"], "cron_delete");
        const id = validatePromptText(obj.id, "id");
        const res = stopById(id, ctx);
        return toolResult({ id, ...res });
      },
    });

    pi.registerTool({
      name: "schedule_wakeup",
      label: "Schedule Self-Paced Wakeup",
      description:
        "Schedule the next self-paced wakeup (60-3600s) for a dynamic /loop, or pass stop: true to end the self-paced loop.",
      promptSnippet: "Schedule the next dynamic wakeup (60-3600s) or stop a self-paced loop.",
      parameters: ScheduleWakeupParameters,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const obj = assertNoUnknownKeys(
          params,
          ["delaySeconds", "reason", "prompt", "noop", "stop"],
          "schedule_wakeup",
        );
        assertResidentSession(ctx, "schedule_wakeup");
        liveCtx = ctx;

        if (obj.stop === true) {
          const cancelledWakeups = pendingWakeup ? 1 : 0;
          pendingWakeup = null;
          selfPacedActive = false;
          selfPacedExpiresAt = null;
          updateStatus(ctx);
          return toolResult({
            stopped: true,
            cancelledWakeups,
          });
        }

        if (typeof obj.delaySeconds !== "number" || !Number.isFinite(obj.delaySeconds)) {
          throw new Error("schedule_wakeup requires a finite numeric delaySeconds unless stop is true.");
        }
        const reason = validatePromptText(obj.reason, "reason");
        const prompt = validatePromptText(obj.prompt, "prompt");

        const rawDelay = Math.round(obj.delaySeconds);
        const clampedDelaySeconds = Math.min(
          MAX_WAKEUP_DELAY_SECONDS,
          Math.max(MIN_WAKEUP_DELAY_SECONDS, rawDelay),
        );
        const wasClamped = clampedDelaySeconds !== obj.delaySeconds;
        const nowMs = clock();
        const scheduledFor = nowMs + clampedDelaySeconds * 1_000;
        const outsideLoop = !selfPacedActive;
        const id = pendingWakeup?.id ?? generateJobId(allIds());

        pendingWakeup = {
          id,
          prompt,
          reason,
          scheduledFor,
          clampedDelaySeconds,
          createdAt: pendingWakeup?.createdAt ?? nowMs,
          expiresAt: selfPacedExpiresAt ?? nowMs + RECURRING_TTL_MS,
          noop: obj.noop === true,
        };
        updateStatus(ctx);

        return toolResult({
          id,
          scheduledFor,
          clampedDelaySeconds,
          wasClamped,
          ...(outsideLoop ? { outsideLoop: true } : {}),
        });
      },
    });

    pi.registerCommand("loop", {
      description:
        "Manage session-scoped scheduled loops: /loop [<interval> <prompt> | <prompt> every <interval> | <prompt> | list | stop <id|all>]",
      handler: handleLoopCommand,
    });
  };
}

export default createLoopExtension();
