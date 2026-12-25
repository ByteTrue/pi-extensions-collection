import {
  formatDuration,
  parseBudgetTokenString,
  validateObjective,
  type SessionGoal,
} from "./state.js";

export const GOAL_USAGE =
  "Usage: /goal [<objective> | --budget <n> <objective> | edit [new objective] | pause | resume | clear]";

export type ParsedGoalCommand =
  | { kind: "status" }
  | { kind: "clear" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "edit"; inlineObjective?: string }
  | { kind: "create"; objective: string; tokenBudget: number | null };

export function parseGoalCommandArgs(rawArgs: string): ParsedGoalCommand {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) return { kind: "status" };

  if (trimmed === "clear") return { kind: "clear" };
  if (trimmed === "pause") return { kind: "pause" };
  if (trimmed === "resume") return { kind: "resume" };
  if (trimmed === "edit") return { kind: "edit" };
  if (/^edit\s+/.test(trimmed)) {
    return { kind: "edit", inlineObjective: trimmed.slice(4).trim() };
  }

  let rest = trimmed;
  let tokenBudget: number | null = null;

  const eqBudget = rest.match(/^--budget=(\S+)(?:\s+([\s\S]*))?$/);
  if (eqBudget && eqBudget[1] !== undefined) {
    tokenBudget = parseBudgetTokenString(eqBudget[1]);
    rest = (eqBudget[2] ?? "").trim();
  } else {
    const spBudget = rest.match(/^--budget\s+(\S+)(?:\s+([\s\S]*))?$/);
    if (spBudget && spBudget[1] !== undefined) {
      tokenBudget = parseBudgetTokenString(spBudget[1]);
      rest = (spBudget[2] ?? "").trim();
    } else if (rest === "--budget") {
      throw new Error("Missing value after --budget. Example: /goal --budget 500k <objective>");
    }
  }

  const objective = validateObjective(rest);
  return { kind: "create", objective, tokenBudget };
}

export function formatGoalSummary(goal: SessionGoal): string {
  const lines = [
    `Status: ${goal.status}`,
    `Objective: ${goal.objective}`,
    `Time used: ${formatDuration(goal.timeUsedSeconds)}`,
    `Tokens used: ${goal.tokensUsed.toLocaleString("en-US")}`,
  ];
  if (goal.tokenBudget !== null) {
    lines.push(`Token budget: ${goal.tokenBudget.toLocaleString("en-US")}`);
  }

  switch (goal.status) {
    case "active":
      lines.push("Commands: /goal edit | /goal pause | /goal clear");
      break;
    case "paused":
    case "blocked":
    case "usage_limited":
      lines.push("Commands: /goal resume | /goal edit | /goal clear");
      break;
    case "budget_limited":
      lines.push("Commands: /goal <new objective> | /goal clear");
      break;
    case "complete":
      lines.push("Commands: /goal <new objective> | /goal edit | /goal clear");
      break;
  }

  return lines.join("\n");
}
