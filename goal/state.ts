import { randomUUID } from "node:crypto";

export type GoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usage_limited"
  | "budget_limited"
  | "complete";

export type ModelGoalStatus = "complete" | "blocked" | "paused";

export const MAX_OBJECTIVE_CHARS = 4_000;
export const GOAL_ENTRY_TYPE = "goal";
export const CONSECUTIVE_FAILURE_LIMIT = 3;
export const CONSECUTIVE_EMPTY_LIMIT = 3;

export interface SessionGoal {
  goalId: string;
  objective: string;
  status: GoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface GoalEntryRecord {
  goal: SessionGoal | null;
}

export interface GoalToolPayload {
  goal: SessionGoal | null;
  remainingTokens: number | null;
  completionBudgetReport: string | null;
}

export interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
}

export function isTerminalStatus(status: GoalStatus): boolean {
  return status === "complete" || status === "budget_limited";
}

export function isModelGoalStatus(value: unknown): value is ModelGoalStatus {
  return value === "complete" || value === "blocked" || value === "paused";
}

export function assertNoUnknownKeys(
  params: unknown,
  allowed: readonly string[],
  toolName: string,
): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`${toolName} parameters must be a JSON object.`);
  }
  const obj = params as Record<string, unknown>;
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(obj).filter((k) => !allowedSet.has(k));
  if (unknown.length > 0) {
    throw new Error(`${toolName} received unknown parameter(s): ${unknown.join(", ")}`);
  }
  return obj;
}

export function validateObjective(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("Goal objective must be a string.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Goal objective must not be empty.");
  }
  const scalarCount = [...trimmed].length;
  if (scalarCount > MAX_OBJECTIVE_CHARS) {
    throw new Error(
      `Goal objective exceeds the ${MAX_OBJECTIVE_CHARS} character limit (got ${scalarCount}). Trim the objective or save full details in a repository file and reference its path.`,
    );
  }
  return trimmed;
}

export function validateTokenBudget(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new Error("token_budget must be a positive integer.");
  }
  return raw;
}

export function parseBudgetTokenString(raw: string): number {
  const trimmed = raw.trim().toLowerCase().replaceAll("_", "").replaceAll(",", "");
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(k|m)?$/);
  if (!match) {
    throw new Error(`Invalid token budget "${raw}". Use a positive integer or shorthand like 500k or 2m.`);
  }
  const base = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1;
  const computed = Math.round(base * multiplier);
  if (!Number.isSafeInteger(computed) || computed <= 0) {
    throw new Error(`Invalid token budget "${raw}". Budget must be a positive integer.`);
  }
  return computed;
}

export function remainingTokensFor(goal: SessionGoal | null): number | null {
  if (!goal || goal.tokenBudget === null) return null;
  return Math.max(0, goal.tokenBudget - goal.tokensUsed);
}

export function createNewGoal(
  objective: string,
  tokenBudget: number | null,
  nowMs: number,
): SessionGoal {
  const validObjective = validateObjective(objective);
  const validBudget = validateTokenBudget(tokenBudget);
  const nowSec = Math.floor(nowMs / 1_000);
  return {
    goalId: randomUUID(),
    objective: validObjective,
    status: "active",
    tokenBudget: validBudget,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: nowSec,
    updatedAt: nowSec,
  };
}

export function applyModelStatusUpdate(
  current: SessionGoal,
  targetStatus: ModelGoalStatus,
  nowMs: number,
): SessionGoal {
  const nowSec = Math.floor(nowMs / 1_000);
  // Codex guard: budget_limited takes precedence over paused/blocked; only complete overrides it.
  if (current.status === "budget_limited" && targetStatus !== "complete") {
    return { ...current };
  }
  return {
    ...current,
    status: targetStatus,
    updatedAt: nowSec,
  };
}

export function computeTokenDelta(usage: UsageLike | undefined): number {
  if (!usage) return 0;
  const input = Math.max(0, Math.floor(usage.input ?? 0));
  const cacheRead = Math.max(0, Math.floor(usage.cacheRead ?? 0));
  const output = Math.max(0, Math.floor(usage.output ?? 0));
  const nonCachedInput = Math.max(0, input - cacheRead);
  return nonCachedInput + output;
}

export function applyTurnAccounting(
  current: SessionGoal,
  tokenDelta: number,
  elapsedSeconds: number,
  nowMs: number,
): { goal: SessionGoal; hitBudgetLimit: boolean } {
  const safeTokenDelta = Math.max(0, Math.floor(tokenDelta));
  const safeElapsed = Math.max(0, Math.floor(elapsedSeconds));
  const tokensUsed = current.tokensUsed + safeTokenDelta;
  const timeUsedSeconds = current.timeUsedSeconds + safeElapsed;
  const hitBudget =
    current.status === "active" &&
    current.tokenBudget !== null &&
    tokensUsed >= current.tokenBudget;
  return {
    goal: {
      ...current,
      tokensUsed,
      timeUsedSeconds,
      status: hitBudget ? "budget_limited" : current.status,
      updatedAt: Math.floor(nowMs / 1_000),
    },
    hitBudgetLimit: hitBudget,
  };
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}m`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens % 1_000 === 0 ? 0 : 1)}k`;
  return String(tokens);
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${rem}s`;
  return `${rem}s`;
}

export function formatStatusBadge(goal: SessionGoal | null, waitingBackgroundCount = 0): string | undefined {
  if (!goal) return undefined;
  const parts: string[] = [
    waitingBackgroundCount > 0 && goal.status === "active"
      ? `goal: active (waiting ${waitingBackgroundCount} bg)`
      : `goal: ${goal.status}`,
  ];
  if (goal.timeUsedSeconds > 0) parts.push(formatDuration(goal.timeUsedSeconds));
  if (goal.tokenBudget !== null) {
    parts.push(`${formatTokenCount(goal.tokensUsed)}/${formatTokenCount(goal.tokenBudget)} tok`);
  } else if (goal.tokensUsed > 0) {
    parts.push(`${formatTokenCount(goal.tokensUsed)} tok`);
  }
  return parts.join(" · ");
}

export function isUsageLimitError(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  return /\b429\b|rate[\s_-]*limit|usage[\s_-]*limit|quota[\s_-]*exceeded|too many requests|credit balance|insufficient_quota/i.test(
    errorMessage,
  );
}

export function isValidGoalRecord(value: unknown): value is SessionGoal {
  if (!value || typeof value !== "object") return false;
  const g = value as Record<string, unknown>;
  const validStatuses: GoalStatus[] = [
    "active",
    "paused",
    "blocked",
    "usage_limited",
    "budget_limited",
    "complete",
  ];
  return (
    typeof g.goalId === "string" &&
    typeof g.objective === "string" &&
    typeof g.status === "string" &&
    validStatuses.includes(g.status as GoalStatus) &&
    (g.tokenBudget === null || typeof g.tokenBudget === "number") &&
    typeof g.tokensUsed === "number" &&
    typeof g.timeUsedSeconds === "number" &&
    typeof g.createdAt === "number" &&
    typeof g.updatedAt === "number"
  );
}

export function reconstructGoalFromBranch(
  entries: ReadonlyArray<{ type: string; customType?: string; data?: unknown }>,
): SessionGoal | null {
  let latest: SessionGoal | null = null;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) continue;
    const data = entry.data as GoalEntryRecord | SessionGoal | null | undefined;
    if (data === null) {
      latest = null;
    } else if (data && typeof data === "object" && "goal" in data) {
      latest = data.goal && isValidGoalRecord(data.goal) ? { ...data.goal } : null;
    } else if (isValidGoalRecord(data)) {
      latest = { ...data };
    }
  }
  return latest;
}
