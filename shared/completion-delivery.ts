import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Message = { customType: string; content: string; display: boolean; details?: unknown };
type Send = (message: Message, options: { deliverAs: "steer"; triggerTurn: boolean }) => void;
export type Completion = { ids?: string[]; message: Message; delivered: () => void; retainReceipt?: boolean };
type Source = { storageDir?: string; sessionId: () => string | null; pending: (sessionId: string) => Completion[]; send: Send };
type State = { sources: Map<string, Source>; timers: Map<string, ReturnType<typeof setTimeout>>; flushing?: Set<string> };
type Notice = { version: 1; profile: string; source: string; sessionId: string; taskId: string; message: Message; retainReceipt?: boolean };

// Process-global registry for active background work (shared across goal, background-terminal, subagent).
export interface BackgroundWorkItem {
  kind: "shell" | "subagent";
  id: string;
  label: string;
}
interface BackgroundWorkProvider {
  running(sessionId: string): BackgroundWorkItem[];
}
const WORK_REGISTRY_KEY = Symbol.for("pi-extensions.background-work");
const workGlobal = globalThis as unknown as Record<symbol, Map<string, BackgroundWorkProvider> | undefined>;
const workProviders = (workGlobal[WORK_REGISTRY_KEY] ??= new Map<string, BackgroundWorkProvider>());

export function registerBackgroundWork(id: string, running: (sessionId: string) => BackgroundWorkItem[]): void {
  workProviders.set(id, { running });
}

export function runningBackgroundWork(sessionId: string): BackgroundWorkItem[] {
  const items: BackgroundWorkItem[] = [];
  for (const provider of workProviders.values()) {
    try {
      items.push(...provider.running(sessionId));
    } catch {}
  }
  return items;
}

const key = Symbol.for("pi-extensions.completion-delivery");
const globals = globalThis as unknown as Record<symbol, State | undefined>;
const state: State = (globals[key] ??= { sources: new Map(), timers: new Map() });
const flushing = (state.flushing ??= new Set());
const hash = (parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const prefix = (profile: string, id: string, sessionId: string): string => hash([profile, id, sessionId]) + "-";
const filename = (notice: Pick<Notice, "profile" | "source" | "sessionId" | "taskId">): string =>
  prefix(notice.profile, notice.source, notice.sessionId) + hash([notice.profile, notice.source, notice.sessionId, notice.taskId]) + ".json";
const timerKey = (profile: string | undefined, sessionId: string): string => JSON.stringify([profile ?? null, sessionId]);
const current = (id: string, source: Source): boolean => globals[key] === state && state.sources.get(id) === source;

function readNotice(path: string, profile: string, id?: string, sessionId?: string): Notice | undefined {
  if (!existsSync(path)) return undefined;
  const notice = JSON.parse(readFileSync(path, "utf8")) as Notice | null;
  if (
    !notice ||
    notice.version !== 1 ||
    notice.profile !== profile ||
    !notice.source ||
    !notice.sessionId ||
    (id !== undefined && notice.source !== id) ||
    (sessionId !== undefined && notice.sessionId !== sessionId) ||
    !notice.taskId ||
    !notice.message ||
    join(profile, filename(notice)) !== path
  ) {
    return undefined;
  }
  return notice;
}

function persist(id: string, source: Source, sessionId: string, completion: Completion): void {
  const profile = source.storageDir;
  const taskId = completion.ids?.[0];
  if (!profile || !sessionId || completion.ids?.length !== 1 || !taskId) return;
  const { customType, content, display, details } = completion.message;
  const notice: Notice = { version: 1, profile, source: id, sessionId, taskId, message: { customType, content, display, details }, retainReceipt: completion.retainReceipt };
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const path = join(profile, filename(notice));
  // Interrupted runs can be rediscovered until their run directory expires.
  if (notice.retainReceipt && existsSync(path.replace(/\.json$/, ".sent"))) return;
  // A notice another process is delivering right now is not missing: leave it claimed.
  if (existsSync(path.replace(/\.json$/, ".claim"))) return;
  // A leftover that cannot be read is not a record of this task: it would block the notice
  // forever, because this function never overwrites. Replace it instead of trusting it.
  if (existsSync(path)) {
    try {
      if (readNotice(path, profile, id, sessionId)) return;
    } catch {
      // Unreadable: fall through and rewrite it.
    }
  }
  const tmp = join(profile, "." + randomUUID() + ".tmp");
  writeFileSync(tmp, JSON.stringify(notice), { mode: 0o600 });
  renameSync(tmp, path);
}

/** A notice nobody will collect: its session never opened again. This is the only sweep the
 * store has, and it runs where the directory is already being read. */
const NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A claim older than this belongs to a process that died mid-delivery. */
const CLAIM_STALE_MS = 10 * 60 * 1000;

function sweepOldNotices(profile: string): void {
  let names: string[];
  try {
    names = readdirSync(profile);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json") && !name.endsWith(".claim") && !name.endsWith(".sent")) continue;
    const path = join(profile, name);
    try {
      const age = Date.now() - statSync(path).mtimeMs;
      if (age > NOTICE_MAX_AGE_MS) {
        unlinkSync(path);
        continue;
      }
      // A claimer that died between claiming and delivering: hand the notice back so the
      // next flush retries it instead of leaving it unowned forever.
      if (name.endsWith(".claim") && age > CLAIM_STALE_MS) renameSync(path, path.replace(/\.claim$/, ".json"));
    } catch {
      // A read-only store keeps the file; the next flush tries again.
    }
  }
}

type Restored = { notice: Notice; claim: string };

function restore(id: string, source: Source, sessionId: string): Restored[] {
  const profile = source.storageDir;
  if (!profile || !existsSync(profile)) return [];
  sweepOldNotices(profile);
  const start = prefix(profile, id, sessionId);
  return readdirSync(profile)
    .filter((name) => name.startsWith(start) && name.endsWith(".json"))
    .flatMap((name): Restored[] => {
      const path = join(profile, name);
      let notice: Notice | undefined;
      try {
        notice = readNotice(path, profile, id, sessionId);
      } catch {
        // Unreadable: handled below, never swallowed silently.
      }
      if (notice) {
        // Rename is atomic, so of two Pi processes only one wins the claim. The loser sees
        // ENOENT and leaves the delivery to the winner.
        const claim = path.replace(/\.json$/, ".claim");
        try {
          renameSync(path, claim);
          // Another process may have sent the notice between our receipt check and persist.
          if (notice.retainReceipt && existsSync(path.replace(/\.json$/, ".sent"))) {
            unlinkSync(claim);
            return [];
          }
          // rename keeps the mtime, so a notice older than CLAIM_STALE_MS would look like a claim
          // whose owner died and be handed back at once - delivering the same task twice.
          const now = new Date();
          utimesSync(claim, now, now);
        } catch {
          return [];
        }
        return [{ notice, claim }];
      }
      // Drop it. persist() will not overwrite an existing file, so a corrupt notice would
      // otherwise be a permanent tombstone for this task, and an invalid one is unusable.
      try {
        unlinkSync(path);
      } catch {
        // Best effort: a read-only store keeps the file and the next flush tries again.
      }
      return [];
    });
}

function acknowledge(claim: string, retainReceipt?: boolean): void {
  try {
    // One rename both removes the pending notice and records successful delivery.
    if (retainReceipt) renameSync(claim, claim.replace(/\.claim$/, ".sent"));
    else unlinkSync(claim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function cancel(profile: string | undefined, sessionId: string): void {
  const timerId = timerKey(profile, sessionId);
  clearTimeout(state.timers.get(timerId));
  state.timers.delete(timerId);
}

function flush(profile: string | undefined, sessionId: string, triggerTurn: boolean): void {
  if (globals[key] !== state) return;
  cancel(profile, sessionId);
  const timerId = timerKey(profile, sessionId);
  if (flushing.has(timerId)) return;
  flushing.add(timerId);
  // These outlive the try block: the turn retry after it depends on them.
  let sentAny = false;
  let triggerSent = false;
  // A claim held by an entry that is never delivered hides its notice until the stale-claim
  // sweep. Every claim is handed back unless its delivery acknowledged it.
  const claims = new Map<string, boolean | undefined>();
  const handBack = (claim: string): void => {
    try {
      renameSync(claim, claim.replace(/\.claim$/, ".json"));
    } catch {
      // Delivered or already handed back.
    }
  };
  try {
    const batch: { id: string; source: Source; completion: Completion; callbacks: (() => void)[]; claims: string[] }[] = [];
    for (const [id, source] of state.sources) {
      if (source.storageDir !== profile || source.sessionId() !== sessionId) continue;
      const covered = new Map<string, (typeof batch)[number]>();
      // Building the batch reaches into every source; one whose runtime was invalidated by a
      // reload used to abort the whole flush before anything was sent.
      let pending: Completion[];
      let notices: Restored[];
      try {
        pending = source.pending(sessionId);
        notices = restore(id, source, sessionId);
        for (const { claim, notice } of notices) claims.set(claim, notice.retainReceipt);
      } catch {
        continue;
      }
      for (const completion of pending) {
        const ids = [...new Set(completion.ids ?? [])];
        const previous = ids.map((taskId) => covered.get(taskId));
        if (previous.some(Boolean)) {
          const first = previous[0];
          if (!first || previous.some((entry) => entry !== first)) throw new Error("overlapping completion groups cannot be delivered safely");
          first.callbacks.push(completion.delivered);
          continue;
        }
        const entry = { id, source, completion, callbacks: [completion.delivered], claims: [] as string[] };
        batch.push(entry);
        for (const taskId of ids) covered.set(taskId, entry);
      }
      for (const { notice, claim } of notices) {
        const live = covered.get(notice.taskId);
        if (live) {
          // The live message can cover several saved notices. Keep all of them until send succeeds.
          live.claims.push(claim);
          continue;
        }
        const entry = { id, source, completion: { message: notice.message, delivered: () => {} }, callbacks: [], claims: [claim] };
        batch.push(entry);
        covered.set(notice.taskId, entry);
      }
    }
    // Resolve which entries will actually be sent before deciding which one carries the
    // turn: a stale source is dropped from the batch, not allowed to abort it.
    const deliverable = batch.filter(
      (entry) => current(entry.id, entry.source) && entry.source.sessionId() === sessionId,
    );
    // An entry dropped here still holds its claim; the finally hands it back.
    // Isolate failures per source, not per batch: one extension whose send throws must not
    // swallow another's notices. Inside one source the order still holds, and a failed entry
    // stops the rest of that source so its retry keeps the original sequence.
    const failed = new Set<string>();
    // The turn rides on the last card. If that card's send throws, no card carries it and the
    // notice sits until the user happens to type something; retry so it still wakes the model.
    for (let index = 0; index < deliverable.length; index++) {
      const { id, source, completion, callbacks, claims: held } = deliverable[index]!;
      if (failed.has(id)) continue;
      // send, acknowledge and the callbacks are one step: an acknowledge that throws used to
      // escape flush and stop every later source, and a callback that throws left the notice on
      // disk after it had already been delivered.
      const carriesTurn = triggerTurn && index === deliverable.length - 1;
      try {
        source.send(completion.message, { deliverAs: "steer", triggerTurn: carriesTurn });
        sentAny = true;
        if (carriesTurn) triggerSent = true;
        for (const claim of held) {
          acknowledge(claim, claims.get(claim));
          claims.delete(claim);
        }
        for (const delivered of new Set(callbacks)) delivered();
      } catch {
        failed.add(id);
        continue;
      }
    }
  } finally {
    for (const claim of claims.keys()) handBack(claim);
    flushing.delete(timerId);
  }
  if (triggerTurn && sentAny && !triggerSent) scheduleFlush(profile, sessionId);
}

function scheduleFlush(profile: string | undefined, sessionId: string): void {
  const timerId = timerKey(profile, sessionId);
  if (state.timers.has(timerId)) return;
  const timer = setTimeout(() => {
    try {
      flush(profile, sessionId, true);
    } catch (error) {
      console.error("Could not retry a completion notice:", error);
    }
  }, 50);
  timer.unref?.();
  state.timers.set(timerId, timer);
}

export function registerCompletionSource(id: string, source: Source) {
  if (source.storageDir) source = { ...source, storageDir: resolve(source.storageDir) };
  state.sources.set(id, source);
  return {
    persist(sessionId: string, completion: Completion): void {
      if (current(id, source)) persist(id, source, sessionId, completion);
    },
    flush(triggerTurn = true): void {
      const sessionId = source.sessionId();
      if (sessionId && current(id, source)) flush(source.storageDir, sessionId, triggerTurn);
    },
    schedule(): void {
      const sessionId = source.sessionId();
      const timerId = sessionId ? timerKey(source.storageDir, sessionId) : "";
      if (!sessionId || !current(id, source) || state.timers.has(timerId)) return;
      const timer = setTimeout(() => {
        try {
          flush(source.storageDir, sessionId, true);
        } catch (error) {
          console.error("Could not deliver completion notices:", error);
        }
      }, 50);
      timer.unref?.();
      state.timers.set(timerId, timer);
    },
    cancel(): void {
      const sessionId = source.sessionId();
      if (sessionId && current(id, source)) cancel(source.storageDir, sessionId);
    },
  };
}
