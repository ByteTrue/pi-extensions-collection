import { randomBytes } from "node:crypto";

export const LOOP_ENTRY_TYPE = "loop";
export const MAX_SCHEDULED_LOOPS = 50;
export const RECURRING_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
export const MIN_WAKEUP_DELAY_SECONDS = 60;
export const MAX_WAKEUP_DELAY_SECONDS = 3_600;
export const SCHEDULER_TICK_MS = 1_000;

export interface ScheduledLoopJob {
  id: string;
  cron: string;
  humanSchedule: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number | null;
  nextFireAt: number;
  lastFiredAt: number | null;
}

export interface SelfPacedWakeup {
  id: string;
  prompt: string;
  reason: string;
  scheduledFor: number;
  clampedDelaySeconds: number;
  createdAt: number;
  expiresAt: number;
  noop: boolean;
}

export interface SelfPacedState {
  active: boolean;
  expiresAt: number | null;
  pending: SelfPacedWakeup | null;
}

export interface LoopEntryRecord {
  sessionId: string;
  jobs: ScheduledLoopJob[];
}

export function createEmptySelfPacedState(): SelfPacedState {
  return { active: false, expiresAt: null, pending: null };
}

export function generateJobId(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = randomBytes(4).toString("hex");
    if (!existing.has(id)) return id;
  }
  return randomBytes(4).toString("hex");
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

export function requireNonEmptyString(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${fieldName} must not be empty.`);
  }
  return trimmed;
}

export function isResidentMode(mode: string): boolean {
  return mode === "tui" || mode === "rpc";
}

export function formatRelativeMs(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1_000));
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  if (hrs < 24) return remMin > 0 ? `${hrs}h${remMin}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

export function formatLoopStatusBadge(
  jobs: ReadonlyArray<ScheduledLoopJob>,
  wakeup: SelfPacedWakeup | null,
  nowMs: number,
): string | undefined {
  if (jobs.length === 0 && !wakeup) return undefined;
  const parts: string[] = [];
  if (jobs.length > 0) {
    parts.push(`${jobs.length} cron`);
  }
  if (wakeup) {
    parts.push("self-paced");
  }
  const nextCandidates: number[] = jobs.map((j) => j.nextFireAt);
  if (wakeup) nextCandidates.push(wakeup.scheduledFor);
  const soonest = Math.min(...nextCandidates);
  const delta = Math.max(0, soonest - nowMs);
  return `loop: ${parts.join(" + ")} · next ${formatRelativeMs(delta)}`;
}

function isValidStoredJob(value: unknown): value is ScheduledLoopJob {
  if (!value || typeof value !== "object") return false;
  const j = value as Record<string, unknown>;
  return (
    typeof j.id === "string" &&
    j.id.length > 0 &&
    typeof j.cron === "string" &&
    typeof j.humanSchedule === "string" &&
    typeof j.prompt === "string" &&
    typeof j.recurring === "boolean" &&
    typeof j.createdAt === "number" &&
    (j.expiresAt === null || typeof j.expiresAt === "number") &&
    typeof j.nextFireAt === "number" &&
    (j.lastFiredAt === null || typeof j.lastFiredAt === "number")
  );
}

/**
 * Reconstructs the latest persisted scheduled loops belonging to `sessionId`.
 * Entries written by a different session (e.g. copied into a forked session file by
 * `/fork` or `pi --fork`) are ignored so forks never inherit or resurrect parent loops.
 */
export function reconstructJobsFromBranch(
  entries: ReadonlyArray<{ type: string; customType?: string; data?: unknown }>,
  sessionId: string,
): ScheduledLoopJob[] {
  let latest: ScheduledLoopJob[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== LOOP_ENTRY_TYPE) continue;
    const data = entry.data as Partial<LoopEntryRecord> | undefined;
    if (!data || typeof data !== "object" || !Array.isArray(data.jobs)) continue;
    if (typeof data.sessionId === "string" && data.sessionId !== sessionId) continue;
    latest = data.jobs.filter(isValidStoredJob).map((j) => ({ ...j }));
  }
  return latest;
}
