import { join } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { registerBackgroundWork } from "../shared/background-work.js";
import {
  attachCompletionDelivery,
  type CompletionFormatAdapter,
  type ManagedCompletionController,
} from "../shared/completion-delivery.js";
import {
  ROSTER_SECTION,
  buildAgentRosterText,
  formatDuration,
  isCodemodeActive,
  runSubagentConfigCommand,
} from "./roles.js";
import { resolveCleanupPeriodDays } from "./worktree.js";
import { isObj, oneLine } from "./rpc-runner.js";
import {
  defaultTaskCoordinator,
  ownsTask,
  subagentManager,
  type BackgroundSubagentTask,
  type JsonObject,
  type PiExtensionContext,
  type PiToolResult,
  type SubagentTaskRecord,
  type SubagentInput,
} from "./task-coordinator.js";

export type { JsonObject, PiExtensionContext, PiToolResult };
export { subagentManager };

const coordinator = defaultTaskCoordinator;

const BACK = "Back";
const VIEW_STATUS = "View status & output";
const STOP_TASK = "Stop task";

interface RunSubagentCommandOptions {
  inheritedModel?: string;
  inheritedThinking?: string;
  codemodeActive?: boolean;
  fallbackSessionId?: string;
}

function resolveEnvOrContextModel(ctx?: PiExtensionContext): string | undefined {
  if (ctx?.model?.provider && ctx?.model?.id) {
    return `${ctx.model.provider}/${ctx.model.id}`;
  }
  const envProvider = process.env.PI_PROVIDER?.trim();
  const envModel = process.env.PI_MODEL?.trim();
  if (envProvider && envModel) return `${envProvider}/${envModel}`;
  if (envModel && envModel.includes("/")) return envModel;
  return undefined;
}

export async function runSubagentCommand(
  ctx: ExtensionCommandContext,
  args = "",
  options?: RunSubagentCommandOptions,
): Promise<void> {
  const explicitSessionId = ctx.sessionManager?.getSessionId?.() ?? options?.fallbackSessionId;
  const sessionId = explicitSessionId ?? "default";
  const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
  const inOriginalSession = () =>
    ctx.sessionManager?.getSessionFile?.() === parentSessionFile &&
    (parentSessionFile !== undefined ||
      (ctx.sessionManager?.getSessionId?.() ?? options?.fallbackSessionId) === explicitSessionId);
  const ownedTask = (id: string) => {
    const task = subagentManager.get(id);
    if (task && inOriginalSession() && ownsTask(task, sessionId, parentSessionFile)) return task;
    ctx.ui?.notify?.(`No subagent task found with id "${id}".`, "warning");
    return undefined;
  };
  const visibleTasks = () => {
    for (const task of coordinator.listInterruptedTasks(sessionId, undefined, parentSessionFile)) {
      const existing = subagentManager.get(task.id);
      if (!existing) subagentManager.register(task);
    }
    return subagentManager.list().filter((task) => ownsTask(task, sessionId, parentSessionFile));
  };
  const trimmed = args.trim();
  if (trimmed) {
    const steerMatch = /^steer\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(trimmed);
    if (steerMatch) {
      const targetId = steerMatch[1]!;
      const message = steerMatch[2]?.trim() ?? "";
      try {
        const result = await coordinator.steerOrContinue(targetId, message, {
          cwd: ctx.cwd ?? process.cwd(),
          parentSessionId: sessionId,
          parentSessionFile,
          hasExplicitSessionId: Boolean(explicitSessionId),
          projectTrusted: ctx.isProjectTrusted?.() ?? false,
          inheritedModel: options?.inheritedModel ?? resolveEnvOrContextModel(ctx),
          inheritedThinking:
            options?.inheritedThinking ?? process.env.PI_REASONING_LEVEL?.trim() ?? undefined,
          codemodeActive: options?.codemodeActive ?? false,
        });
        if (result.kind === "not_found") {
          ctx.ui?.notify?.(`No subagent task found with id "${targetId}".`, "warning");
          return;
        }
        if (result.kind === "empty_message") {
          ctx.ui?.notify?.("Usage: /subagent steer <id> <message>", "warning");
          return;
        }
        if (result.kind === "continued") {
          ctx.ui?.notify?.(
            `Task ${result.task.id} already settled (${result.task.status}); sent as a Continuation Message — new task ID: ${result.continuedId}.`,
            "info",
          );
          return;
        }
        ctx.ui?.notify?.(result.receipt, result.disposition === "queued" ? "warning" : "info");
      } catch (error) {
        ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "warning");
      }
      return;
    }
    const stopMatch = /^(?:(?:stop|kill)\s+)?(\S+)$/i.exec(trimmed);
    const targetId = stopMatch ? stopMatch[1]! : trimmed;
    const task = ownedTask(targetId);
    if (!task) return;
    if (task.status !== "running" || !subagentManager.stop(task.id)) {
      ctx.ui?.notify?.(`[${task.id}] is already ${task.status}; nothing to stop.`, "info");
      return;
    }
    ctx.ui?.notify?.(`Stopped ${task.id} (${task.agent ?? "subagent"}).`, "info");
    return;
  }

  if (!ctx.hasUI) return;

  while (inOriginalSession()) {
    const tasks = visibleTasks();
    if (tasks.length === 0) {
      ctx.ui.notify(
        "No subagent tasks in current session. (Use /subagent-config to configure roles.)",
        "info",
      );
      return;
    }

    const running = tasks.filter((t) => t.status === "running").length;
    const now = Date.now();
    const optionsList = tasks.map((t) => {
      const elapsed = formatDuration(Math.max(0, (t.finishedAt ?? now) - t.startedAt));
      return `[${t.status}] ${t.agent ?? "subagent"}: ${oneLine(t.description, 60)} (${elapsed}) — ${t.id}`;
    });

    const selected = await ctx.ui.select(
      `Subagent tasks (${running} running, ${tasks.length} total)`,
      [...optionsList, BACK],
    );
    if (!selected || selected === BACK) return;

    const picked = tasks[optionsList.indexOf(selected)];
    if (!picked) continue;

    while (true) {
      const current = ownedTask(picked.id);
      if (!current) break;
      const actions = [VIEW_STATUS];
      if (current.status === "running") actions.push(STOP_TASK);
      actions.push(BACK);

      const action = await ctx.ui.select(
        `[${current.id}] ${current.agent ?? "subagent"} · ${current.status} — ${oneLine(current.description, 60)}`,
        actions,
      );
      if (!action || action === BACK) break;
      const latest = ownedTask(picked.id);
      if (!latest) break;

      if (action === VIEW_STATUS) {
        const statusText = coordinator.formatTaskStatus(latest);
        const body = latest.output.trim()
          ? `${statusText}\n\n--- Output ---\n${latest.output}`
          : statusText;
        await ctx.ui.editor(`Subagent ${latest.id} (${latest.agent ?? "subagent"})`, body);
        continue;
      }

      if (action === STOP_TASK) {
        const confirmed = await ctx.ui.confirm(
          "Stop this subagent task?",
          `${latest.id} (${latest.agent ?? "subagent"}): ${latest.description}`,
        );
        if (!confirmed) continue;
        const confirmedTask = ownedTask(picked.id);
        if (confirmedTask && subagentManager.stop(confirmedTask.id)) {
          ctx.ui.notify(
            `Stopped ${confirmedTask.id} (${confirmedTask.agent ?? "subagent"}).`,
            "info",
          );
        }
        break;
      }
    }
  }
}

registerBackgroundWork("subagent", (sessionId, sessionFile) =>
  subagentManager
    .list()
    .filter((task) => task.status === "running" && ownsTask(task, sessionId, sessionFile))
    .map((task) => ({
      kind: "subagent",
      id: task.sessionId ?? task.progress?.run.sessionId ?? task.id,
      label: task.agent ? `${task.agent}: ${task.description}` : task.description,
    })),
);

export default function subagentExtension(pi: {
  registerTool?: (tool: JsonObject) => void;
  registerCommand?: (
    name: string,
    opts: {
      description?: string;
      handler: (args: string, ctx: ExtensionCommandContext) => unknown;
    },
  ) => void;
  registerShortcut?: (
    key: string,
    opts: {
      description?: string;
      handler: (ctx: PiExtensionContext) => unknown;
    },
  ) => void;
  registerMessageRenderer?: ExtensionAPI["registerMessageRenderer"];
  sendMessage?: (
    message: {
      customType?: string;
      content: string;
      display?: boolean;
      details?: unknown;
    },
    opts?: { deliverAs?: "followUp" | "steer"; triggerTurn?: boolean },
  ) => void;
  on?: (event: string, handler: (event: unknown, ctx?: PiExtensionContext) => unknown) => void;
  getThinkingLevel?: () => string;
  getSettings?: () => { cleanupPeriodDays?: unknown };
}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  const renderExit: MessageRenderer = (message, { expanded, outputPad, keyText }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const label = theme.bold(theme.fg("customMessageLabel", `[${message.customType}]`));
    const rawDetails = message.details as
      | Record<string, unknown>
      | Record<string, unknown>[]
      | undefined;
    const details = Array.isArray(rawDetails) ? undefined : rawDetails;
    const id = typeof details?.id === "string" ? details.id : undefined;
    const rawStatus = typeof details?.status === "string" ? details.status : undefined;
    const state = rawStatus === "succeeded" ? "completed" : rawStatus;
    const description = typeof details?.description === "string" ? details.description : undefined;
    const fallback =
      content.split("\n").find((line) => line.trim() && !line.trimStart().startsWith("<")) ??
      "(no output)";
    const summary = oneLine(
      id ? `${id}${state ? ` ${state}` : ""}${description ? ` — ${description}` : ""}` : fallback,
      120,
    );
    const text = expanded
      ? `${label}\n${content}`
      : `${label} ${summary} ${theme.fg("dim", `(${keyText("app.tools.expand")} to expand)`)}`;
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  };
  pi.registerMessageRenderer?.("subagent-notify", renderExit);

  let activeUi: PiExtensionContext["ui"] | undefined;
  let statusTicker: ReturnType<typeof setInterval> | undefined;

  let activeParentSessionFile: string | undefined;
  const updateStatus = () => {
    const sid = completions.sessionId();
    if (!sid) return;
    const tasks = subagentManager
      .list()
      .filter((task) => ownsTask(task, sid, activeParentSessionFile));
    const text = coordinator.formatStatus(tasks);
    activeUi?.setStatus?.("subagent", text);
    if (text && !statusTicker) {
      statusTicker = setInterval(() => updateStatus(), 1000);
      statusTicker.unref?.();
    } else if (!text && statusTicker) {
      clearInterval(statusTicker);
      statusTicker = undefined;
    }
  };

  const syncContext = (ctx?: PiExtensionContext) => {
    if (ctx?.ui) activeUi = ctx.ui;
    if (ctx?.sessionManager) {
      const sid = ctx.sessionManager.getSessionId?.();
      if (sid) completions.setSessionId(sid);
      activeParentSessionFile = ctx.sessionManager.getSessionFile?.();
    }
  };

  let activeParentModel: string | undefined;
  let activeParentThinking: string | undefined;

  const trackSessionModel = (modelObj?: { provider?: string; id?: string }) => {
    if (modelObj?.provider && modelObj?.id) {
      activeParentModel = `${modelObj.provider}/${modelObj.id}`;
    }
  };

  const resolveInheritedModel = (ctx?: PiExtensionContext): string | undefined => {
    if (ctx?.model?.provider && ctx?.model?.id) {
      activeParentModel = `${ctx.model.provider}/${ctx.model.id}`;
      return activeParentModel;
    }
    if (activeParentModel) return activeParentModel;
    return resolveEnvOrContextModel(ctx);
  };

  const resolveInheritedThinking = (): string | undefined =>
    pi.getThinkingLevel?.() ??
    activeParentThinking ??
    process.env.PI_REASONING_LEVEL?.trim() ??
    undefined;

  const batchHeader = (batch: readonly BackgroundSubagentTask[], suffix: string): string => {
    const failed = batch.filter((task) => task.status === "failed").length;
    return `${batch.length} background subagent tasks completed${failed > 0 ? `, ${failed} failed` : ""}${suffix}:`;
  };

  const subagentCompletionFormat: CompletionFormatAdapter<BackgroundSubagentTask> = {
    customType: "subagent-notify",
    fullSeparator: "\n\n---\n\n",
    fullHeader: (batch) => batchHeader(batch, "") + "\n\n",
    formatFull: (task) => coordinator.asyncRunPointer(task) + coordinator.formatExitMessage(task),
    fullLimit: (_batch, cap) => cap - 100,
    summaryHeader: (batch) => batchHeader(batch, " (full results omitted)"),
    summaryLimit: (batch, cap) => cap - (batch[0]?.asyncRun ? 100 : 0),
    formatSummaryLine: (task, maxLineChars) => {
      const state = coordinator.formatSummaryState(task);
      const details = coordinator.toSummaryDetails(task);
      const sessionFile = typeof details.sessionFile === "string" ? details.sessionFile : undefined;
      const sessionId = typeof details.sessionId === "string" ? details.sessionId : undefined;
      const cwd = typeof details.cwd === "string" ? details.cwd : undefined;
      const location =
        sessionFile ??
        (sessionId && cwd ? `${sessionId} (cwd: ${cwd})` : (sessionId ?? cwd ?? "unavailable"));
      const pointer = coordinator.asyncRunPointer(task);
      return (
        pointer +
        oneLine(
          `- ${task.id} — ${state}; session log: ${location}`,
          Math.max(0, maxLineChars - pointer.length),
        )
      );
    },
    wrapContent: (content, tasks) => {
      const first = tasks[0];
      return (
        (first?.asyncRun ? coordinator.asyncRunNoticeHeader(first, tasks.length) + "\n" : "") +
        content
      );
    },
    details: (task) => coordinator.toMessageDetails(task),
    summaryDetails: (task) => coordinator.toSummaryDetails(task),
  };

  const noticeKey = (id: string, file?: string) =>
    file === undefined ? id : JSON.stringify(["file", file]);
  let recoveredOrphans = false;
  const completions: ManagedCompletionController<BackgroundSubagentTask> =
    attachCompletionDelivery<BackgroundSubagentTask>({
      id: "subagent",
      storageDir: join(coordinator.resolveAgentDir(), "completion-notices"),
      pendingKey: { key: Symbol.for("@bytetrue/pi-subagent.pending-exits"), format: "tasks" },
      format: subagentCompletionFormat,
      pi,
      onDelivered: (task) => subagentManager.notificationDelivered?.(task.id),
      noticeScope: {
        current: (id) => noticeKey(id, activeParentSessionFile),
        task: (task) => noticeKey(task.parentSessionId, task.parentSessionFile),
      },
      pendingOnSessionStart: (sessionId) =>
        subagentManager
          .list()
          .filter(
            (task) =>
              task.notificationPending && ownsTask(task, sessionId, activeParentSessionFile),
          ),
      // shortcut: legacy records lack delivery state, so first upgrade may replay an old notice; exactly-once needs a host handoff API.
      adoptLegacy: () =>
        subagentManager
          .list()
          .filter(
            (task) =>
              task.status !== "running" &&
              task.notifyOnExit &&
              task.notificationPending === undefined,
          ),
      onPersistError: (task, error) =>
        console.warn(`Could not persist subagent completion ${task.id}: ${error}`),
      onFlushError: (error) => console.warn("Could not deliver subagent completions:", error),
      hooks: {
        resolveSessionId: (ctx, reason) => {
          if (ctx?.sessionManager) activeParentSessionFile = ctx.sessionManager.getSessionFile?.();
          return (
            ctx?.sessionManager?.getSessionId?.() ??
            completions.sessionId() ??
            (reason === "switch" ? null : "default")
          );
        },
        onSessionStart: async (_event, ctx) => {
          trackSessionModel(ctx?.model);
          syncContext(ctx);
          updateStatus();
          await coordinator.recoverOrphans({ scanRunDirs: !recoveredOrphans });
          if (!recoveredOrphans) {
            recoveredOrphans = true;
            // Like Claude Code's -p runs, non-interactive sessions leave worktree cleanup to a
            // later interactive session instead of sweeping on startup.
            if (ctx?.mode !== "print" && ctx?.mode !== "json") {
              let cleanupPeriodDays: number | undefined;
              try {
                cleanupPeriodDays = resolveCleanupPeriodDays(pi.getSettings?.());
                if (cleanupPeriodDays === undefined) {
                  console.warn("Skipping isolated worktree sweep: cleanupPeriodDays must be a number >= 1.");
                }
              } catch (error) {
                console.warn(`Skipping isolated worktree sweep: cannot read cleanupPeriodDays: ${(error as Error).message}`);
              }
              if (cleanupPeriodDays !== undefined) {
                const leftovers = await coordinator.sweepWorktrees({ cleanupPeriodDays });
                if (leftovers.length) {
                  const noun = leftovers.length === 1 ? "worktree" : "worktrees";
                  const verb = leftovers.length === 1 ? "needs" : "need";
                  activeUi?.notify?.(
                    `${leftovers.length} leftover isolated ${noun} ${verb} review. Worktree contents were kept for safety.`,
                    "warning",
                  );
                }
              }
            }
          }
        },
        onSessionSwitch: (_event, ctx) => {
          syncContext(ctx);
          updateStatus();
        },
        onSessionShutdown: async (_event, ctx, info) => {
          const closingFile = activeParentSessionFile;
          await coordinator.pruneWorktrees();
          if (statusTicker) {
            clearInterval(statusTicker);
            statusTicker = undefined;
          }
          if (info?.isReload) {
            activeUi = undefined;
            return;
          }
          (ctx?.ui ?? activeUi)?.setStatus?.("subagent", undefined);
          activeUi = undefined;
          await subagentManager.clearSession(
            info?.sessionId ?? "default",
            () => info?.flush(false),
            closingFile,
          );
        },
      },
    });

  subagentManager.init(
    (task) => {
      completions.enqueue(task);
    },
    (task) => {
      updateStatus();
      if (task) coordinator.publishAsyncRunStatus(task);
    },
  );

  const sessionContextFor = (ctx?: PiExtensionContext) => {
    syncContext(ctx);
    const explicitSessionId = ctx?.sessionManager?.getSessionId?.() ?? completions.sessionId();
    return {
      cwd: ctx?.cwd ?? process.cwd(),
      parentSessionId: explicitSessionId ?? "default",
      parentSessionFile: activeParentSessionFile,
      hasExplicitSessionId: Boolean(explicitSessionId),
      projectTrusted: ctx?.isProjectTrusted?.() ?? false,
      inheritedThinking: resolveInheritedThinking(),
      inheritedModel: resolveInheritedModel(ctx),
      codemodeActive: isCodemodeActive(pi),
    };
  };

  pi.registerCommand?.("subagent", {
    description:
      "Browse subagent tasks, steer one with /subagent steer <id> <message>, or stop one with /subagent stop <id>",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      syncContext(ctx as unknown as PiExtensionContext);
      await runSubagentCommand(ctx, args, {
        inheritedModel: resolveInheritedModel(ctx as unknown as PiExtensionContext),
        inheritedThinking: resolveInheritedThinking(),
        codemodeActive: isCodemodeActive(pi),
        fallbackSessionId: completions.sessionId() ?? undefined,
      });
      updateStatus();
    },
  });

  pi.registerCommand?.("subagent-config", {
    description:
      "Configure built-in roles (explore, general) or create custom subagent role Markdown files",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      syncContext(ctx as unknown as PiExtensionContext);
      await runSubagentConfigCommand(
        pi as unknown as Pick<ExtensionAPI, "sendUserMessage">,
        args,
        ctx as unknown as PiExtensionContext,
      );
    },
  });

  pi.registerTool?.({
    name: "subagent",
    label: "Subagent",
    description: `Delegate ONE self-contained task to an isolated child agent session. 'agent' is required: pass the name of a role from the roster in the system prompt, matching its trigger description to the job; roles come from .pi/agents/ (project, trusted projects only) and ~/.pi/agent/agents/ (global). 'description' is a short 3-5 word label shown to the user.\n\nThe call returns at once with a task id and child sessionID; the result arrives later as a new message that starts your next turn, and a report over about 40,000 characters arrives as a path to read — until then, continue with other work or end your turn. Do not sleep, poll, or ask the child for status, and work on tasks that do not overlap with the child's files. Children share your working directory unless 'cwd' or 'isolation' says otherwise: when several children will write to one repository, pass isolation: "worktree" so each works in its own git worktree. To run several tasks at once, make multiple subagent calls in the same message; use subagent_status to check one, subagent_steer to add mid-run guidance or to continue a settled task (including one that stopped at a role budget or stall limit — a Continuation Message starts a new run of the same child session using the role's current configuration), and subagent_stop to stop one. Tool access and any turn or timeout limits belong strictly to the role's Markdown frontmatter, never to this call.`,
    promptSnippet:
      "Delegate a self-contained job to a roster role in an isolated child session; the call returns at once and the result arrives later as a new message.",
    promptGuidelines: [
      "Use subagent when the job is self-contained and large enough to repay the child reading its own context; keep short or interleaved work in this session",
      "Pass 'agent' with a roster role whose trigger description matches the job — e.g. 'explore' for a read-only codebase search; there is no anonymous child",
      "Pass 'description' as a short 3-5 word label: it titles the child session and the completion notice",
      "After a subagent starts, continue with non-overlapping work or end your turn; its output arrives as a new message that starts your next turn",
    ],
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "The task prompt to execute (REQUIRED).",
        },
        agent: {
          type: "string",
          description:
            "Required agent role. Pass the name of a role from the roster in the system prompt — a built-in role ('general' for multi-step work, 'explore' for read-only search), or a role document under .pi/agents/ (trusted project) or ~/.pi/agent/agents/ (global). A name that matches no document is rejected with the list of available roles.",
        },
        description: {
          type: "string",
          description:
            "Required short 3-5 word label for the task, displayed to the user and used as the child session title.",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory, resolved relative to the parent session workspace.",
        },
        isolation: {
          type: "string",
          enum: ["off", "worktree"],
          description:
            'Optional isolated worktree. "worktree" runs the child in a temporary git worktree created from the parent session\'s HEAD, so parallel writers do not share a checkout; the worktree is removed when the task settles, and any work is preserved on a branch named in the result. "off", or omitting it, runs the child in the parent\'s working directory.',
        },
      },
      required: ["task", "agent", "description"],
      additionalProperties: false,
    },
    execute: (
      _id: string,
      input: SubagentInput,
      signal?: AbortSignal,
      onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) =>
      coordinator.launch({
        ...sessionContextFor(ctx),
        input,
        signal,
        onUpdate,
      }),
  });

  pi.registerTool?.({
    name: "subagent_steer",
    label: "Steer Subagent",
    description:
      "Send a message to one subagent task by id. To a running task it is a Steer Message: Pi incorporates it at the next safe point without interrupting the current tool or restarting the task (a queued receipt means Pi accepted it, not that the model has consumed it). To a task that already settled — completed, failed, or stopped at a role budget or stall limit — it is a Continuation Message: it starts a new run of the same child session with a fresh budget from the role's current frontmatter and returns a new task id linked by revivedFrom.",
    promptSnippet:
      "Steer one running subagent task, or continue a settled one with a Continuation Message.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
        message: {
          type: "string",
          minLength: 1,
          description:
            "Guidance to incorporate at the next safe point; for a settled task, the continuation request (e.g. 'Continue remaining work').",
        },
      },
      required: ["id", "message"],
      additionalProperties: false,
    },
    execute: async (
      _id: string,
      input: { id?: string; message?: string },
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
      const result = await coordinator.steerOrContinue(
        String(input?.id ?? ""),
        String(input?.message ?? ""),
        sessionContextFor(ctx),
      );
      if (result.kind === "not_found") {
        throw new Error(`No subagent task found with id "${input?.id}".`);
      }
      if (result.kind === "empty_message") {
        throw new Error("The message must not be empty.");
      }
      if (result.kind === "continued") {
        return {
          content: [
            {
              type: "text",
              text: [
                `Task ${result.task.id} already settled (${result.task.status}); the message was sent as a Continuation Message, starting a new run of the same child session (${result.task.sessionId}).`,
                `New task ID: ${result.continuedId}. Its full result will arrive as a new message. Do not sleep, poll, ask it for status, or duplicate its work; continue on non-overlapping tasks, or end your turn if there is nothing else to do.`,
              ].join("\n"),
            },
          ],
          details: result.details,
        };
      }
      return {
        content: [{ type: "text", text: result.receipt }],
        details: result.details,
      };
    },
  });

  pi.registerTool?.({
    name: "subagent_status",
    label: "Subagent Status",
    description:
      "Check one subagent task by id: status, elapsed time, current activity (running tool, turns, token/cost, model), recent tool calls, and the child session log path — read that file for the full model behaviour history. The full result is reported automatically as a new message when the task completes, so don't poll.",
    promptSnippet: "Check one subagent task.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (
      _id: string,
      input: { id?: string },
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
      const session = sessionContextFor(ctx);
      const task = coordinator.findSessionTask(
        String(input?.id ?? "").trim(),
        session.parentSessionId,
        session.parentSessionFile,
      );
      if (!task) {
        throw new Error(`No subagent task found with id "${input?.id}".`);
      }
      const status = coordinator.formatTaskStatus(task);
      const text =
        task.status === "running"
          ? `${status}\nResult arrives as a new message when it completes.`
          : status;
      return {
        content: [{ type: "text", text }],
        details: coordinator.toMessageDetails(task),
      };
    },
  });

  pi.registerTool?.({
    name: "subagent_stop",
    label: "Stop Subagent",
    description:
      "Stop a running subagent task by id. The child is cancelled and the call returns at once; the cancellation notice arrives later as its own message. A task that has already settled is reported as such rather than stopped. Use it when the task is on the wrong track or no longer needed: a task stopped at a role budget or stall limit is a resumable failure, and subagent_steer continues it with a fresh budget. The id comes from the subagent call or subagent_status.",
    promptSnippet: "Stop one subagent task.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Task id from the subagent call." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (
      _id: string,
      input: { id?: string },
      _signal?: AbortSignal,
      _onUpdate?: (r: PiToolResult) => void,
      ctx?: PiExtensionContext,
    ) => {
      const session = sessionContextFor(ctx);
      const task = coordinator.findSessionTask(
        String(input?.id ?? "").trim(),
        session.parentSessionId,
        session.parentSessionFile,
      );
      if (!task) {
        throw new Error(`No subagent task found with id "${input?.id}".`);
      }
      if (task.status !== "running" || !subagentManager.stop(task.id)) {
        const settled = subagentManager.get(task.id) ?? task;
        return {
          content: [
            {
              type: "text",
              text: `[${settled.id}] is already ${settled.status}; nothing to stop.`,
            },
          ],
          details: coordinator.toMessageDetails(settled),
        };
      }
      const stopped = subagentManager.get(task.id) ?? task;
      return {
        content: [
          {
            type: "text",
            text: `Stopped ${stopped.id} (${stopped.agent ?? "subagent"}).`,
          },
        ],
        details: coordinator.toMessageDetails(stopped),
      };
    },
  });

  pi.on?.("before_agent_start", (event, ctx) => {
    syncContext(ctx);
    trackSessionModel(ctx?.model);
    const sections = isObj(event)
      ? (event as { systemPromptOptions?: { sections?: Record<string, string> } })
          .systemPromptOptions?.sections
      : undefined;
    if (!sections) return;
    const activeRoster = buildAgentRosterText(
      ctx?.cwd ?? process.cwd(),
      ctx?.isProjectTrusted?.() ?? false,
    );
    if (activeRoster)
      sections[ROSTER_SECTION] = `Available subagent roles for this session:\n${activeRoster}`;
    else delete sections[ROSTER_SECTION];
  });

  pi.on?.("model_select", (event) => {
    const ev = event as { model?: { provider?: string; id?: string } };
    trackSessionModel(ev?.model);
  });

  pi.on?.("thinking_level_select", (event) => {
    const ev = event as { level?: string };
    if (ev?.level) activeParentThinking = ev.level;
  });
}
