export interface ParsedCron {
  raw: string;
  normalized: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface ParsedIntervalResult {
  cron: string;
  humanSchedule: string;
  roundedNote?: string;
}

const FIVE_MINUTE_CACHE_INTERVAL_MS = 285_000; // 4m45s (stays inside 5m prompt cache TTL)
const MAX_RECURRING_JITTER_MS = 30 * 60 * 1_000;
const MAX_ONESHOT_EARLY_MS = 90_000;
const CLEAN_MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30] as const;
const CLEAN_HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;

function parseField(
  token: string,
  min: number,
  max: number,
  fieldName: string,
  mapValue?: (n: number) => number,
): Set<number> {
  if (!/^[0-9*,/-]+$/.test(token)) {
    throw new Error(`Invalid cron ${fieldName} field "${token}": unsupported characters or aliases.`);
  }
  const values = new Set<number>();
  const parts = token.split(",");
  for (const part of parts) {
    if (part.length === 0) {
      throw new Error(`Invalid cron ${fieldName} field "${token}": empty list item.`);
    }
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) {
      throw new Error(`Invalid cron ${fieldName} field "${token}": multiple '/' in "${part}".`);
    }
    const rangePart = stepSplit[0]!;
    const stepPart = stepSplit[1];
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid cron ${fieldName} step "${stepPart}".`);
      }
      step = Number(stepPart);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Invalid cron ${fieldName} step "${stepPart}": must be >= 1.`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        throw new Error(`Invalid cron ${fieldName} range "${rangePart}".`);
      }
      start = Number(bounds[0]!);
      end = Number(bounds[1]!);
      if (start < min || end > max || start > end) {
        throw new Error(
          `Invalid cron ${fieldName} range "${rangePart}": expected ${min}..${max} with start <= end.`,
        );
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid cron ${fieldName} value "${rangePart}".`);
      }
      start = Number(rangePart);
      if (start < min || start > max) {
        throw new Error(`Invalid cron ${fieldName} value ${start}: expected ${min}..${max}.`);
      }
      end = stepPart !== undefined ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapValue ? mapValue(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Invalid cron ${fieldName} field "${token}": matches no values.`);
  }
  return values;
}

export function parseCron(expr: string): ParsedCron {
  if (typeof expr !== "string") {
    throw new Error("Invalid cron expression: must be a string.");
  }
  const fields = expr.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expr}": expected 5 fields (minute hour dom month dow), got ${fields.length}.`,
    );
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    raw: expr,
    normalized: fields.join(" "),
    minutes: parseField(minRaw, 0, 59, "minute"),
    hours: parseField(hourRaw, 0, 23, "hour"),
    daysOfMonth: parseField(domRaw, 1, 31, "day-of-month"),
    months: parseField(monthRaw, 1, 12, "month"),
    daysOfWeek: parseField(dowRaw, 0, 7, "day-of-week", (v) => (v === 7 ? 0 : v)),
    domWildcard: domRaw === "*",
    dowWildcard: dowRaw === "*",
  };
}

function dayMatches(parsed: ParsedCron, date: Date): boolean {
  const domOk = parsed.daysOfMonth.has(date.getDate());
  const dowOk = parsed.daysOfWeek.has(date.getDay());
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowOk;
  if (parsed.dowWildcard) return domOk;
  // Standard vixie-cron OR semantics when both DOM and DOW are constrained.
  return domOk || dowOk;
}

export function nextRawCronMatch(parsed: ParsedCron, afterMs: number): number {
  const startMinuteMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const cursor = new Date(startMinuteMs);
  const limitYear = cursor.getFullYear() + 5;

  while (cursor.getFullYear() <= limitYear) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }
  throw new Error(`Cron expression "${parsed.normalized}" never matches within 5 years.`);
}

export function isFiveMinuteCacheSchedule(normalizedCron: string): boolean {
  return normalizedCron === "*/5 * * * *" || normalizedCron === "0-59/5 * * * *";
}

function deterministicUnitFraction(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}

export function computeNextFireAt(
  parsed: ParsedCron,
  jobId: string,
  afterMs: number,
  recurring: boolean,
): number {
  if (recurring && isFiveMinuteCacheSchedule(parsed.normalized)) {
    return afterMs + FIVE_MINUTE_CACHE_INTERVAL_MS;
  }

  const raw = nextRawCronMatch(parsed, afterMs);

  if (!recurring) {
    const minute = new Date(raw).getMinutes();
    if (minute === 0 || minute === 30) {
      const earlyMs = Math.floor(deterministicUnitFraction(jobId) * MAX_ONESHOT_EARLY_MS);
      return Math.max(afterMs + 1_000, raw - earlyMs);
    }
    return raw;
  }

  const following = nextRawCronMatch(parsed, raw);
  const gapMs = Math.max(60_000, following - raw);
  const maxJitterMs = Math.min(Math.floor(gapMs / 2), MAX_RECURRING_JITTER_MS);
  const jitterMs = Math.floor(deterministicUnitFraction(jobId) * maxJitterMs);
  return raw + jitterMs;
}

export function describeCronSchedule(normalizedCron: string): string {
  if (normalizedCron === "* * * * *") return "Every minute";
  const everyMin = normalizedCron.match(/^\*\/(\d+) \* \* \* \*$/);
  if (everyMin) {
    const n = Number(everyMin[1]);
    return n === 1 ? "Every minute" : `Every ${n} minutes`;
  }
  const everyHour = normalizedCron.match(/^0 \*\/(\d+) \* \* \*$/);
  if (everyHour) {
    const n = Number(everyHour[1]);
    return n === 1 ? "Every hour" : `Every ${n} hours`;
  }
  if (normalizedCron === "0 * * * *") return "Every hour";
  const daily = normalizedCron.match(/^(\d+) (\d+) \* \* \*$/);
  if (daily) {
    const mm = String(Number(daily[1])).padStart(2, "0");
    const hh = String(Number(daily[2])).padStart(2, "0");
    return `Daily at ${hh}:${mm}`;
  }
  const everyDays = normalizedCron.match(/^0 0 \*\/(\d+) \* \*$/);
  if (everyDays) {
    const n = Number(everyDays[1]);
    return n === 1 ? "Every day" : `Every ${n} days`;
  }
  return `Cron "${normalizedCron}"`;
}

function nearestStep<T extends number>(target: number, candidates: readonly T[]): T {
  let best = candidates[0]!;
  let bestDiff = Math.abs(target - best);
  for (const c of candidates) {
    const diff = Math.abs(target - c);
    if (diff <= bestDiff) {
      best = c;
      bestDiff = diff;
    }
  }
  return best;
}

export function intervalToCron(amount: number, unit: "s" | "m" | "h" | "d"): ParsedIntervalResult {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid interval amount "${amount}": must be positive.`);
  }

  let totalMinutes: number;
  let roundedFrom: string | undefined;

  if (unit === "s") {
    totalMinutes = Math.max(1, Math.ceil(amount / 60));
    if (amount < 60 || amount % 60 !== 0) {
      roundedFrom = `${amount}s`;
    }
  } else if (unit === "m") {
    totalMinutes = Math.max(1, Math.round(amount));
  } else if (unit === "h") {
    totalMinutes = Math.max(1, Math.round(amount * 60));
  } else {
    const days = Math.max(1, Math.round(amount));
    if (days === 1) {
      return { cron: "0 0 * * *", humanSchedule: "Every day" };
    }
    const clampedDays = Math.min(31, days);
    const cron = `0 0 */${clampedDays} * *`;
    return {
      cron,
      humanSchedule: `Every ${clampedDays} days`,
      ...(clampedDays !== days ? { roundedNote: `Rounded ${days}d to every ${clampedDays} days.` } : {}),
    };
  }

  if (totalMinutes < 60) {
    const step = nearestStep(totalMinutes, CLEAN_MINUTE_STEPS);
    const cron = step === 1 ? "* * * * *" : `*/${step} * * * *`;
    const humanSchedule = describeCronSchedule(cron);
    const note =
      roundedFrom !== undefined
        ? `Rounded ${roundedFrom} to ${humanSchedule.toLowerCase()} (${cron}).`
        : step !== totalMinutes
          ? `Rounded ${totalMinutes}m to nearest clean cron interval: ${humanSchedule.toLowerCase()} (${cron}).`
          : undefined;
    return { cron, humanSchedule, ...(note ? { roundedNote: note } : {}) };
  }

  if (totalMinutes < 24 * 60) {
    const exactHours = totalMinutes / 60;
    const step = nearestStep(exactHours, CLEAN_HOUR_STEPS);
    const cron = step === 1 ? "0 * * * *" : `0 */${step} * * *`;
    const humanSchedule = describeCronSchedule(cron);
    const note =
      roundedFrom !== undefined
        ? `Rounded ${roundedFrom} to ${humanSchedule.toLowerCase()} (${cron}).`
        : Math.abs(exactHours - step) > 1e-6
          ? `Rounded ${unit === "m" ? `${totalMinutes}m` : `${amount}h`} to nearest clean cron interval: ${humanSchedule.toLowerCase()} (${cron}).`
          : undefined;
    return { cron, humanSchedule, ...(note ? { roundedNote: note } : {}) };
  }

  const days = Math.min(31, Math.max(1, Math.round(totalMinutes / (24 * 60))));
  const cron = days === 1 ? "0 0 * * *" : `0 0 */${days} * *`;
  const humanSchedule = describeCronSchedule(cron);
  const exactDays = totalMinutes / (24 * 60);
  const note =
    Math.abs(exactDays - days) > 1e-6
      ? `Rounded to ${humanSchedule.toLowerCase()} (${cron}).`
      : undefined;
  return { cron, humanSchedule, ...(note ? { roundedNote: note } : {}) };
}
