import { intervalToCron, type ParsedIntervalResult } from "./cron.js";
import { formatRelativeMs, type ScheduledLoopJob, type SelfPacedWakeup } from "./state.js";

export const LOOP_USAGE =
  "Usage: /loop [<interval> <prompt> | <prompt> every <interval> | <prompt> | list | stop <id|all>]";

export type ParsedLoopCommand =
  | { kind: "manage" }
  | { kind: "list" }
  | { kind: "stop"; target: string }
  | { kind: "fixed"; interval: ParsedIntervalResult; prompt: string }
  | { kind: "self-paced"; prompt: string };

function normalizeUnit(raw: string): "s" | "m" | "h" | "d" {
  const lower = raw.toLowerCase();
  if (lower === "s" || lower.startsWith("sec")) return "s";
  if (lower === "m" || lower.startsWith("min")) return "m";
  if (lower === "h" || lower.startsWith("hr") || lower.startsWith("hour")) return "h";
  return "d";
}

export function parseLoopCommandArgs(rawArgs: string): ParsedLoopCommand {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) return { kind: "manage" };

  if (trimmed === "list") return { kind: "list" };
  if (trimmed === "stop") {
    throw new Error("Missing target after /loop stop. Usage: /loop stop <id|all>");
  }
  if (/^stop\s+/.test(trimmed)) {
    const target = trimmed.slice(4).trim();
    if (!target) {
      throw new Error("Missing target after /loop stop. Usage: /loop stop <id|all>");
    }
    return { kind: "stop", target };
  }

  // Bare interval with no prompt (e.g. `/loop 5m`) is a missing-prompt error, not a self-paced prompt.
  if (/^\d+(?:\.\d+)?(s|m|h|d)$/i.test(trimmed)) {
    throw new Error(`Missing prompt after interval "${trimmed}". ${LOOP_USAGE}`);
  }

  // Leading shorthand interval: e.g. `5m check deploy`, `30s poll`, `2h review`, `1d digest`
  const leading = trimmed.match(/^(\d+(?:\.\d+)?)(s|m|h|d)\s+([\s\S]+)$/i);
  if (leading && leading[1] !== undefined && leading[2] !== undefined && leading[3] !== undefined) {
    const amount = Number(leading[1]);
    const unit = normalizeUnit(leading[2]);
    const prompt = leading[3].trim();
    return {
      kind: "fixed",
      interval: intervalToCron(amount, unit),
      prompt,
    };
  }

  // Trailing `every <n> <unit>` clause: e.g. `check PR comments every 2 hours`, `check CI every 15m`
  const trailing = trimmed.match(
    /^([\s\S]+?)\s+every\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i,
  );
  if (trailing && trailing[1] !== undefined && trailing[2] !== undefined && trailing[3] !== undefined) {
    const prompt = trailing[1].trim();
    const amount = Number(trailing[2]);
    const unit = normalizeUnit(trailing[3]);
    return {
      kind: "fixed",
      interval: intervalToCron(amount, unit),
      prompt,
    };
  }

  return { kind: "self-paced", prompt: trimmed };
}

export function renderSelfPacedStartPrompt(prompt: string): string {
  return [
    `[loop self-paced] ${prompt}`,
    "",
    "You are running a self-paced `/loop` in this session. Perform the requested check/action now.",
    "When this iteration finishes:",
    "- If further checks are needed, call `schedule_wakeup({ delaySeconds, reason, prompt })` choosing an appropriate delay between 60 and 3600 seconds based on what you observed, and briefly state the chosen delay and reason.",
    "- If nothing changed since the last check, pass `noop: true`.",
    "- When the task is finished or no further monitoring is needed, call `schedule_wakeup({ stop: true })` (or simply do not schedule another wakeup).",
  ].join("\n");
}

export function formatLoopList(
  jobs: ReadonlyArray<ScheduledLoopJob>,
  wakeup: SelfPacedWakeup | null,
  nowMs: number,
): string {
  if (jobs.length === 0 && !wakeup) {
    return "No scheduled loops or pending wakeups in this session.";
  }
  const lines: string[] = [];
  for (const job of jobs) {
    const nextIn = formatRelativeMs(Math.max(0, job.nextFireAt - nowMs));
    const kind = job.recurring ? job.humanSchedule : `One-shot (${job.cron})`;
    lines.push(`${job.id}  ${kind}  [next in ${nextIn}]  ${job.prompt}`);
  }
  if (wakeup) {
    const nextIn = formatRelativeMs(Math.max(0, wakeup.scheduledFor - nowMs));
    const noopTag = wakeup.noop ? " [noop]" : "";
    lines.push(
      `${wakeup.id}  self-paced (${wakeup.clampedDelaySeconds}s: ${wakeup.reason})${noopTag}  [next in ${nextIn}]  ${wakeup.prompt}`,
    );
  }
  return lines.join("\n");
}
