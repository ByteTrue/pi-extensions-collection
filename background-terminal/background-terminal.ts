import { basename, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  getAgentDir,
  SettingsManager,
  truncateLine,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ToolResultEvent,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type BackgroundWorkRegistry } from "../shared/background-work.js";
import {
  attachCompletionDelivery,
  createCompletionDeliveryHub,
  type CompletionDeliveryHub,
  type CompletionFormatAdapter,
  type CompletionLifecycleEventTarget,
} from "../shared/completion-delivery.js";
import { type ProcessSupervisor } from "../shared/process-supervision.js";
import {
  BackgroundManager,
  createBackgroundBashOperations,
  createBackgroundTerminalRuntime,
  createDefaultBackgroundTerminalRuntime,
  describeOutput,
  MANAGER_TASKS_KEY,
  MAX_TIMEOUT_SECONDS,
  NOTIFICATION_TAIL_LINES,
  OUTPUT_FILE_CAP_BYTES,
  prependAgentBinToPath,
  runningBackgroundWork,
  TAIL_PREVIEW_CHARS,
  type BackgroundExecOptions,
  type BackgroundOperations,
  type BackgroundStatus,
  type BackgroundTask,
  type BackgroundTerminalRuntime,
  type BackgroundWorkItem,
} from "./runtime.js";

export {
  BackgroundManager,
  createBackgroundBashOperations,
  describeOutput,
  MANAGER_TASKS_KEY,
  OUTPUT_FILE_CAP_BYTES,
  runningBackgroundWork,
  type BackgroundExecOptions,
  type BackgroundOperations,
  type BackgroundStatus,
  type BackgroundTask,
  type BackgroundWorkItem,
};

const defaultRuntime = createDefaultBackgroundTerminalRuntime();
export const manager = defaultRuntime.manager;
export const sweepOrphanLogs = (): void => defaultRuntime.sweepOrphanLogs();
export const reapOrphans = (onOrphan?: (task: BackgroundTask) => boolean): Promise<void> =>
  defaultRuntime.reapOrphans(onOrphan);

const PENDING_EXITS_KEY = Symbol.for("@bytetrue/pi-background-terminal.pending-exits.v2");

export interface RegisterBackgroundTerminalOptions {
  runtime?: BackgroundTerminalRuntime;
  storageDir?: string;
  operations?: BackgroundOperations;
  supervisor?: ProcessSupervisor;
  workRegistry?: BackgroundWorkRegistry;
  completionStorageDir?: string;
  completionHub?: CompletionDeliveryHub;
  pendingKey?: symbol;
}

// ---------------------------------------------------------------------------
// background_run / background_status / background_kill
// ---------------------------------------------------------------------------

function registerBackgroundRunTool(pi: ExtensionAPI, taskManager: BackgroundManager): void {
  let cached: {
    key: string;
    settings: { commandPrefix?: string; shellPath?: string };
  } | null = null;

  pi.registerTool({
    name: "background_run",
    label: "Run Command in Background",
    description: `Starts a shell command in the background and returns immediately with a task id; the command keeps running on its own. Use it for work that should run hands-off — builds, test suites, dev servers, watch mode. When you need the output to decide your next step, use bash instead. After it starts, continue with other work or end your turn: its exit — natural, failed, or timed-out — arrives as a new message that starts your next turn. That notification is how you wait. There is no lifetime by default; pass timeout to set one (0 also means no timeout), and a task that hits it is killed and reported. The exit notice includes recent output. Read the log file only for missing details, not to wait for completion.`,
    promptSnippet: `Start a command in the background; its exit arrives later as a new message. Use bash when you need the result now.`,
    // Positive-first wording (decision 001): each line says what to do; the wait model is stated
    // explicitly because a bare "do not poll" left a vacuum the model filled with `sleep`.
    promptGuidelines: [
      "Use background_run for work that should run hands-off — builds, test suites, dev servers, watch mode — anything you can leave running while you do other things",
      "When you need a command's output to decide your next step, use bash — it blocks and returns the output",
      "After background_run returns, the command is already running: continue with other work or end your turn. Its exit arrives as a new message that starts your next turn — that notification is how you wait. If nothing else is ready, end your turn instead of repeatedly checking background_status or reading the log",
      "There is no lifetime by default; pass timeout (seconds) only when the command must be killed at a bound, and restart with background_run when that timeout notification arrives to renew a long-running service. Pi kills every task when the session exits",
      "For a long-running command you do not need to block on, use background_run instead of tying up bash",
    ],
    parameters: Type.Object({
      command: Type.String({ minLength: 1, description: "The shell command to run in the background" }),
      timeout: Type.Optional(
        Type.Number({
          minimum: 0,
          maximum: MAX_TIMEOUT_SECONDS,
          description:
            "Lifetime cap in seconds. Omit or pass 0 for no timeout; a positive value kills the task when it expires and the completion notice says so. Negative or non-finite values are treated as absent.",
        }),
      ),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // Settings are resolved from the live ctx: an untrusted project's settings must not
      // influence shell resolution here, exactly like Pi's own built-in creation.
      const key = `${ctx.isProjectTrusted() ? "t" : "u"}:${ctx.cwd}`;
      if (cached?.key !== key) {
        cached = { key, settings: resolveShellOptions(ctx.cwd, ctx.isProjectTrusted()) };
      }
      const task = taskManager.start(params.command, ctx.cwd, ctx.sessionManager.getSessionId(), {
        timeoutSeconds: params.timeout,
        shellPath: cached.settings.shellPath,
        env: sessionEnv(ctx),
        commandPrefix: cached.settings.commandPrefix,
      });
      const lifetime =
        task.timeoutSeconds && task.timeoutSeconds > 0
          ? `Lifetime: ${task.timeoutSeconds}s; it will be killed if it runs longer.`
          : "No lifetime cap; it runs until it exits or the session ends.";
      return {
        content: [
          {
            type: "text",
            text: [
              `Started in background: ${task.id}`,
              `status: running`,
              `Output file: ${task.outputPath}`,
              lifetime,
              "Its exit will arrive as a new message with recent output. Do not poll or sleep on it: continue with other work, or end your turn instead of rereading the log.",
            ].join("\n"),
          },
        ],
        details: task,
      };
    },
  });
}

function resolveShellOptions(cwd: string, trusted: boolean): { commandPrefix?: string; shellPath?: string } {
  // The built-in shell tools run with the user's shellPath / shellCommandPrefix settings;
  // the extension API does not expose the live SettingsManager, so read the same files
  // through SettingsManager itself, honoring the project-trust decision. A broken settings
  // file must not take the extension down — fall back to defaults.
  try {
    const settings = SettingsManager.create(cwd, undefined, { projectTrusted: trusted });
    return {
      commandPrefix: settings.getShellCommandPrefix(),
      shellPath: settings.getShellPath() ?? undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Mirrors the built-in tool's session environment (PI_SESSION_ID and friends) plus the
 * agent bin dir prepended to PATH — the built-in does this via getShellEnv()
 * (dist/utils/shell.js), which is not exported from the package entry.
 */
function sessionEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile) env.PI_SESSION_FILE = sessionFile;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  return prependAgentBinToPath(env);
}

function registerBackgroundStatusTool(pi: ExtensionAPI, taskManager: BackgroundManager): void {
  let lastPreview: Pick<BackgroundTask, "id" | "lineCount" | "tail"> | undefined;
  pi.registerTool({
    name: "background_status",
    label: "Background Task Status",
    description:
      "Check a background task by id. Returns status, exit code, output-file path, line count, and recent output. Use once for a progress check. Unchanged running previews are abbreviated. End your turn to await the exit notice.",
    promptSnippet: "Check one background task.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Task id from background_run." }),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parentSessionId = ctx.sessionManager.getSessionId();
      const task = taskManager.get(params.id, parentSessionId);
      if (!task) throw new Error(`No background task found with id "${params.id}".`);

      const unchanged = task.status === "running" && lastPreview?.id === task.id &&
        lastPreview.lineCount === task.lineCount && lastPreview.tail === task.tail;
      lastPreview = task.status === "running" ? { id: task.id, lineCount: task.lineCount, tail: task.tail } : undefined;
      const text = [
        formatSummary(task),
        `Output file: ${task.outputPath}`,
        `Lines so far: ${task.lineCount}`,
        formatPreview(task, unchanged),
      ].join("\n");

      return { content: [{ type: "text", text }], details: task };
    },
  });
}

function formatPreview(task: BackgroundTask, unchanged: boolean): string {
  if (unchanged) return "Preview unchanged. Continue other work or end your turn; the exit notice arrives automatically.";
  if (task.status === "running") {
    return task.tail ? `Output so far (still running):\n${stripTerminal(task.tail)}` : "(no output yet, still running)";
  }
  const preview = task.tail ? `Recent output:\n${stripTerminal(task.tail)}` : "(no output)";
  return preview + "\nUse the read tool on the output file path above to see the full output.";
}

function formatSummary(task: BackgroundTask): string {
  const parts = [`[${task.id}] ${task.command}`, `status: ${task.status}`];
  if (task.exitCode !== null) parts.push(`exitCode: ${task.exitCode}`);
  if (task.error) parts.push(`error: ${task.error}`);
  return parts.join(" | ");
}

function registerBackgroundKillTool(pi: ExtensionAPI, taskManager: BackgroundManager): void {
  pi.registerTool({
    name: "background_kill",
    label: "Stop Background Task",
    description:
      "Stop a running background task by id. Pi terminates the process and waits up to five seconds for it to exit, so the call can block briefly; the result reports whether the stop was confirmed, and an unconfirmed stop is an error that leaves the task tracked. A task that already finished is reported as already done rather than stopped. Use it when a build, dev server or watch process is no longer wanted, and leave a task running when you still need its output, because the exit notice carries that output. The id comes from background_run or background_status.",
    promptSnippet: "Stop one background task.",
    parameters: Type.Object({
      id: Type.String({ minLength: 1, description: "Task id from background_run." }),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const parentSessionId = ctx.sessionManager.getSessionId();
      const task = taskManager.get(params.id, parentSessionId);
      if (!task) throw new Error(`No background task found with id "${params.id}".`);
      if (task.status !== "running") {
        return {
          content: [{ type: "text", text: `[${task.id}] is already ${task.status}; nothing to stop.` }],
          details: task,
        };
      }

      await taskManager.stopAndWait(params.id, parentSessionId);

      return {
        content: [{ type: "text", text: `Stopped ${task.id} (${task.command}).` }],
        details: taskManager.get(params.id, parentSessionId) ?? task,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// /background menu
// ---------------------------------------------------------------------------

const BACK = "Back";
const VIEW_OUTPUT = "View output";
const KILL = "Kill";

async function runBackgroundCommand(taskManager: BackgroundManager, ctx: ExtensionCommandContext, args = ""): Promise<void> {
  const sessionId = ctx.sessionManager.getSessionId();
  const trimmed = args.trim();
  if (trimmed) {
    const stopMatch = /^(?:(?:stop|kill)\s+)?(\S+)$/.exec(trimmed);
    const taskId = stopMatch ? stopMatch[1]! : trimmed;
    await taskManager.stopAndWait(taskId, sessionId);
    return;
  }
  if (!ctx.hasUI || ctx.mode === "rpc") return;

  while (true) {
    const tasks = taskManager.list(sessionId).filter((task) => task.status === "running");
    if (tasks.length === 0) {
      ctx.ui.notify("No running background commands.", "info");
      return;
    }

    const taskOptions = tasks.map(formatTaskOption);
    const selected = await ctx.ui.select("Background commands", [...taskOptions, BACK]);
    if (!selected || selected === BACK) return;

    const task = tasks[taskOptions.indexOf(selected)];
    if (!task) continue;
    await runTaskMenu(taskManager, ctx, task, sessionId);
  }
}

function registerBackgroundCommand(pi: ExtensionAPI, taskManager: BackgroundManager, onRefresh?: () => void): void {
  pi.registerCommand("background", {
    description: "Browse running background commands, view their output, or stop one",
    handler: async (args, ctx) => {
      await runBackgroundCommand(taskManager, ctx, args);
      if (ctx.mode === "rpc") onRefresh?.();
    },
  });
}

async function runTaskMenu(
  taskManager: BackgroundManager,
  ctx: ExtensionCommandContext,
  task: BackgroundTask,
  sessionId: string,
): Promise<void> {
  while (true) {
    const current = taskManager.get(task.id, sessionId) ?? task;
    const actions = [VIEW_OUTPUT];
    if (current.status === "running") actions.push(KILL);
    actions.push(BACK);

    const action = await ctx.ui.select(`${current.command} — ${current.status}`, actions);
    if (!action || action === BACK) return;

    if (action === VIEW_OUTPUT) {
      await showOutput(ctx, current);
      continue;
    }

    if (action === KILL) {
      const confirmed = await ctx.ui.confirm("Stop this background command?", current.command);
      if (!confirmed) continue;
      try {
        await taskManager.stopAndWait(current.id, sessionId);
        ctx.ui.notify("Background command stopped.", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
      return;
    }
  }
}

async function showOutput(ctx: ExtensionCommandContext, task: BackgroundTask): Promise<void> {
  const output = [
    `Output file: ${task.outputPath}`,
    `The log saves the first ${Math.round(OUTPUT_FILE_CAP_BYTES / 1024 / 1024)} MiB; any file truncation is marked in the log.`,
    `Recent output (last ${NOTIFICATION_TAIL_LINES} lines, up to ${TAIL_PREVIEW_CHARS} characters):`,
    formatNotificationOutput(task),
  ].join("\n\n");
  await ctx.ui.editor(`Output preview — ${truncateLine(task.command.replace(/\s+/g, " ").trim(), 100).text}`, output);
}

function formatTaskOption(task: BackgroundTask): string {
  const command = truncateLine(task.command.replace(/\s+/g, " ").trim(), 100).text;
  return `[${task.status}] ${command} — ${task.id}`;
}

// ---------------------------------------------------------------------------
// extension entry point
// ---------------------------------------------------------------------------

export default function registerBackgroundTerminal(
  pi: ExtensionAPI,
  options?: RegisterBackgroundTerminalOptions,
): void {
  const runtime = options
    ? (options.runtime ?? createBackgroundTerminalRuntime({
        storageDir: options.storageDir,
        operations: options.operations,
        supervisor: options.supervisor,
        workRegistry: options.workRegistry,
      }))
    : defaultRuntime;
  const completionStorageDir = options
    ? (options.completionStorageDir ?? join(runtime.storageDir(), "completion-notices"))
    : join(getAgentDir(), "completion-notices");
  const completionHub = options ? (options.completionHub ?? createCompletionDeliveryHub()) : undefined;
  const pendingKey = options ? options.pendingKey : PENDING_EXITS_KEY;

  pi.registerMessageRenderer("background-exit", (message, { expanded, outputPad, keyText }, theme) => {
    const content = typeof message.content === "string" ? message.content : "";
    const label = theme.bold(theme.fg("customMessageLabel", `[${message.customType}]`));
    const details = message.details as Partial<BackgroundTask> | Partial<BackgroundTask>[] | undefined;
    const detail = Array.isArray(details) ? undefined : details;
    const state = detail && notificationState(detail);
    const fallback = content.split("\n").find((line) => line.trim() && !line.trimStart().startsWith("<")) ?? "(no output)";
    const summary = truncateLine(
      detail?.id
        ? `${detail.id}${state ? ` ${state}` : ""}${detail.command ? ` — ${detail.command}` : ""}`
        : fallback,
      120,
    ).text;
    const text = expanded
      ? `${label}\n${content}`
      : `${label} ${summary} ${theme.fg("dim", `(${keyText("app.tools.expand")} to expand)`)}`;
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  });

  let updateStatus: (() => void) | undefined;
  const bindStatusUpdater = (ctx: ExtensionContext, sessionId: string) => {
    updateStatus = () => {
      if (ctx.mode === "rpc") {
        const tasks = runtime.manager.list(sessionId).map(({ id, command, status, createdAt }) => ({
          id,
          command,
          status,
          createdAt,
        }));
        ctx.ui.setStatus("background-terminal", JSON.stringify(tasks));
        return;
      }
      const running = runtime.manager.list(sessionId).filter((task) => task.status === "running").length;
      ctx.ui.setStatus("background-terminal", running === 0 ? undefined : `bg:${running}`);
    };
    updateStatus();
  };

  let lastPage: string | undefined;
  let remindTask: string | undefined;

  const completions = attachCompletionDelivery<BackgroundTask>({
    id: "background-terminal",
    storageDir: completionStorageDir,
    pendingKey,
    hub: completionHub,
    format: backgroundCompletionFormat,
    // ExtensionAPI.on overloads omit the legacy "session_switch" event name that tests/hosts still emit.
    pi: pi as unknown as CompletionLifecycleEventTarget,
    onDelivered: (task) => runtime.manager.notificationDelivered(task.id),
    pendingOnSessionStart: (sessionId) => runtime.manager.pendingNotifications(sessionId),
    onPersistError: (task, error) => console.warn(`Could not persist background completion ${task.id}: ${error}`),
    onFlushError: (error) => console.warn("Could not deliver background completions:", error),
    hooks: {
      onAgentStart: () => {
        lastPage = undefined;
        remindTask = undefined;
      },
      onSessionStart: async (_event, ctx) => {
        // Recover crashed owners before new work, without blocking timers or the UI. A recovered
        // orphan is reported to the session that started it; without that the parent never learns
        // its command died. Run on every session start, not just the first: a previous pass may
        // have skipped a journal whose owner was still alive (for example a Subagent child that
        // was killed later in the same startup), and a failed kill keeps its journal for a retry.
        await runtime.reapOrphans((task) => completions.enqueue(task));
        runtime.sweepOrphanLogs();
        bindStatusUpdater(ctx, ctx.sessionManager.getSessionId());
      },
      onSessionSwitch: (_event, ctx) => {
        bindStatusUpdater(ctx, ctx.sessionManager.getSessionId());
      },
      onSessionShutdown: async (_event, ctx, info) => {
        // "reload" re-fires session_shutdown/session_start on the SAME session (extensions and config
        // hot-reload), it does not end the session. Background tasks must survive a /reload.
        if (info?.isReload) {
          updateStatus = undefined;
          return;
        }
        const sessionId = ctx.sessionManager.getSessionId();
        ctx.ui.setStatus("background-terminal", undefined);
        updateStatus = undefined;
        await runtime.manager.clearSession(sessionId, true);
      },
    },
  });

  runtime.manager.init(
    (task) => {
      completions.enqueue(task);
    },
    () => updateStatus?.(),
  );

  registerBackgroundCommand(pi, runtime.manager, () => updateStatus?.());
  registerBackgroundRunTool(pi, runtime.manager);
  registerBackgroundStatusTool(pi, runtime.manager);
  registerBackgroundKillTool(pi, runtime.manager);

  pi.on("tool_result", (event, ctx) => {
    if (event.toolName === "bash" && event.isError) {
      return appendBashTimeoutHint(event.content);
    }
    // Keep read results byte-for-byte intact, including nested reads in scripts. Only the
    // model's next request gets a hint when the same live log page was read twice.
    if (event.toolName !== "read" || event.isError) return;
    const { path, offset, limit } = event.input;
    if (typeof path !== "string") return;
    const id = basename(path, ".log");
    if (!id.startsWith("bg_")) return;
    const task = runtime.manager.get(id, ctx.sessionManager.getSessionId());
    if (task?.status !== "running" || resolve(ctx.cwd, path) !== task.outputPath) return;
    const page = JSON.stringify([id, offset ?? 1, limit]);
    if (lastPage === page) remindTask = id;
    lastPage = page;
  });
  pi.on("context", (event, ctx) => {
    const id = remindTask;
    remindTask = undefined;
    if (!id || runtime.manager.get(id, ctx.sessionManager.getSessionId())?.status !== "running") return;
    return { messages: [...event.messages, {
      role: "custom" as const, customType: "background-wait", display: false, timestamp: Date.now(),
      content: `Repeated log read for ${id}. Its exit will arrive automatically. Continue other work or end your turn.`,
    }] };
  });
}

function notificationState(task: Pick<Partial<BackgroundTask>, "status" | "error">): string | undefined {
  return task.status === "exited" ? task.error ? "failed" : "completed" : task.status;
}

function formatExitMessage(task: BackgroundTask): string {
  const state = notificationState(task);
  const body: string[] = [formatNotificationOutput(task)];

  if (task.status === "timed_out") {
    body.push(
      `Timed out after ${task.timeoutSeconds ?? "?"} seconds. Do not start another copy while it is still being stopped; restart with background_run to renew it if the service should keep running.`,
    );
  } else if (task.status === "failed") {
    body.push(`Error: ${task.error ?? "unknown error"}`);
  } else if (task.status === "killed") {
    body.push("The task was stopped.");
  }
  if (task.error && task.status !== "failed") body.push(`Error: ${task.error}`);
  if (task.exitCode !== null) body.push(`Exit code: ${task.exitCode}`);
  body.push(`Full output: ${task.outputPath}`);

  return `<shell id="${escapeAttribute(task.id)}" state="${state}" command="${escapeAttribute(task.command)}">\n${body.join("\n\n")}\n</shell>`;
}

function summaryDetails(task: BackgroundTask): Record<string, unknown> {
  return {
    id: task.id,
    parentSessionId: task.parentSessionId,
    status: task.status,
    exitCode: task.exitCode,
    outputPath: task.outputPath,
    ...(task.error ? { error: truncateLine(task.error, 200).text } : {}),
  };
}

const backgroundCompletionFormat: CompletionFormatAdapter<BackgroundTask> = {
  customType: "background-exit",
  fullSeparator: "\n\n",
  fullHeader: (batch) => `${batch.length} background tasks finished:\n\n`,
  formatFull: formatExitMessage,
  summaryHeader: (batch) => `${batch.length} background tasks finished; output summarized to bound this notice:`,
  formatSummaryLine: (task, maxLineChars) => {
    const error = task.error ? `; Error: ${truncateLine(task.error, 200).text}` : "";
    const raw = `- ${task.id}: ${notificationState(task)}; Output: ${task.outputPath}${error}`;
    const limit = Math.max(0, maxLineChars - 99);
    return raw.length > limit ? truncateLine(raw, limit).text : raw;
  },
  details: (task) => task,
  summaryDetails,
};

const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Strip terminal control sequences from model-facing output; the raw stream
 * stays in the output file for `read`. */
function stripTerminal(text: string): string {
  return stripVTControlCharacters(text).replace(CONTROL_PATTERN, "");
}

/** Bounded tail for completion notices and the output menu; the log is capped separately. */
function formatNotificationOutput(task: BackgroundTask): string {
  const raw = stripTerminal(task.tail).replace(/\s+$/, "");
  if (!raw) return "(no output)";
  const all = raw.split("\n");
  const truncatedByLines = all.length > NOTIFICATION_TAIL_LINES;
  const lines = truncatedByLines ? all.slice(-NOTIFICATION_TAIL_LINES) : all;
  const text = lines.join("\n").slice(-TAIL_PREVIEW_CHARS);
  const truncated = Boolean(task.tailTruncated) || truncatedByLines;
  return truncated ? `[earlier output omitted]\n${text}` : text;
}

const BASH_TIMEOUT_STATUS_PATTERN =
  /(?:^|\n\n)Command timed out after \d+(?:\.\d+)? seconds(?:\. The shell exited with code [^\n]+)?\s*$/;
const BASH_TIMEOUT_HINT =
  "If this is a dev server, watcher, or long-running command, use background_run instead of retrying bash with a larger timeout.";

function appendBashTimeoutHint(content: ToolResultEvent["content"]): ToolResultEventResult | undefined {
  let lastTextIndex = -1;
  for (let index = content.length - 1; index >= 0; index--) {
    if (content[index]?.type === "text") {
      lastTextIndex = index;
      break;
    }
  }
  if (lastTextIndex < 0) return undefined;
  const block = content[lastTextIndex]!;
  if (block.type !== "text" || !BASH_TIMEOUT_STATUS_PATTERN.test(block.text)) return undefined;
  const next = content.slice();
  next[lastTextIndex] = { ...block, text: `${block.text.trimEnd()}\n\n${BASH_TIMEOUT_HINT}` };
  return { content: next };
}

function escapeAttribute(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
