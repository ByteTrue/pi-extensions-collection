import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_COMPLETION_BATCH_CAP_CHARS = 50_000;

export interface CompletionMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}

export type CompletionSend = (
  message: CompletionMessage,
  options: { deliverAs: "steer"; triggerTurn: boolean },
) => void;

export interface Completion {
  ids?: string[];
  message: CompletionMessage;
  delivered: () => void;
  retainReceipt?: boolean;
}

export interface CompletionTaskRef {
  id: string;
  parentSessionId: string;
}

export interface CompletionSource {
  storageDir?: string;
  sessionId: () => string | null;
  noticeKey?: (sessionId: string) => string;
  pending: (sessionId: string) => Completion[];
  send: CompletionSend;
}

export interface CompletionHandle {
  persist(sessionId: string, completion: Completion): void;
  persistMany(sessionId: string, completions: readonly Completion[]): void;
  flush(triggerTurn?: boolean): void;
  schedule(): void;
  cancel(): void;
}

export interface PendingKeyConfig {
  key: symbol;
  /** "array" stores `T[]`; "tasks" stores `{ tasks: T[]; legacyAdopted?: boolean }`. */
  format?: "array" | "tasks";
}

export interface CompletionFormatAdapter<T extends CompletionTaskRef> {
  customType: string;
  batchCapChars?: number;
  fullSeparator: string;
  fullHeader?: (batch: readonly T[]) => string;
  formatFull: (task: T) => string;
  summaryHeader: (batch: readonly T[]) => string;
  formatSummaryLine: (task: T, maxLineChars: number) => string;
  wrapContent?: (content: string, tasks: readonly T[]) => string;
  fullLimit?: (batch: readonly T[], capChars: number) => number;
  summaryLimit?: (batch: readonly T[], capChars: number) => number;
  details: (task: T) => unknown;
  summaryDetails: (task: T) => unknown;
  retainReceipt?: boolean;
}

export interface FormattedCompletionBatch<T extends CompletionTaskRef> {
  content: string;
  tasks: T[];
  summarized: boolean;
}

export interface CompletionLifecycleEventTarget {
  on?: {
    (event: "agent_start", handler: (event: unknown, ctx: any) => any): unknown;
    (event: "turn_end", handler: (event: unknown, ctx: any) => any): unknown;
    (event: "agent_settled", handler: (event: unknown, ctx: any) => any): unknown;
    (event: "session_start", handler: (event: unknown, ctx: any) => any): unknown;
    (event: "session_switch", handler: (event: unknown, ctx: any) => any): unknown;
    (event: "session_shutdown", handler: (event: unknown, ctx: any) => any): unknown;
  };
  sendMessage?: (
    message: CompletionMessage,
    options?: { deliverAs?: "followUp" | "steer"; triggerTurn?: boolean },
  ) => void;
}

export interface CompletionShutdownInfo {
  isReload: boolean;
  sessionId: string | null;
  flush: (triggerTurn?: boolean) => void;
}

export interface ManagedCompletionOptions<T extends CompletionTaskRef> {
  id: string;
  storageDir?: string;
  pendingKey?: symbol | PendingKeyConfig;
  format: CompletionFormatAdapter<T>;
  pi: CompletionLifecycleEventTarget;
  send?: CompletionSend;
  onDelivered?: (task: T) => void;
  pendingOnSessionStart?: (sessionId: string) => readonly T[];
  /** Scope durable and in-memory notices without splitting the shared turn batch. */
  noticeScope?: {
    current: (sessionId: string) => string;
    task: (task: T) => string;
  };
  adoptLegacy?: () => readonly T[];
  onPersistError?: (task: T, error: unknown) => void;
  onFlushError?: (error: unknown) => void;
  hooks?: {
    onAgentStart?: (event: unknown, ctx?: any) => unknown;
    onSessionStart?: (event: unknown, ctx?: any) => unknown;
    onSessionSwitch?: (event: unknown, ctx?: any) => unknown;
    onSessionShutdown?: (event: unknown, ctx: any, info: CompletionShutdownInfo) => unknown;
    resolveSessionId?: (ctx: any, reason: "start" | "switch" | "shutdown") => string | null;
    isReloadShutdown?: (event: unknown) => boolean;
  };
  /** Optional hub override for isolated tests; defaults to the reload-safe process-global hub. */
  hub?: CompletionDeliveryHub;
}

export interface ManagedCompletionController<T extends CompletionTaskRef> {
  enqueue(task: T): boolean;
  persistTask(
    sessionId: string,
    task: T,
    options?: {
      retainReceipt?: boolean;
      useSummaryDetails?: boolean;
      onError?: (error: unknown) => void;
    },
  ): boolean;
  flush(triggerTurn?: boolean): void;
  schedule(): void;
  cancel(): void;
  sessionId(): string | null;
  setSessionId(sessionId: string | null): void;
  isBusy(): boolean;
}

interface DeliveryState {
  sources: Map<string, CompletionSource>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  flushing?: Set<string>;
}

export interface CompletionDeliveryHub {
  registerSource(id: string, source: CompletionSource): CompletionHandle;
  attach<T extends CompletionTaskRef>(
    options: Omit<ManagedCompletionOptions<T>, "hub">,
  ): ManagedCompletionController<T>;
  dispose(): void;
}

type Notice = {
  version: 1;
  profile: string;
  source: string;
  sessionId: string;
  taskId: string;
  taskIds?: string[];
  message: CompletionMessage;
  retainReceipt?: boolean;
};

/** A notice nobody will collect: its session never opened again. This is the only sweep the
 * store has, and it runs where the directory is already being read. */
const NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A claim older than this belongs to a process that died mid-delivery. */
const CLAIM_STALE_MS = 10 * 60 * 1000;

const hash = (parts: string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const prefix = (profile: string, id: string, sessionId: string): string =>
  hash([profile, id, sessionId]) + "-";
const filename = (notice: Pick<Notice, "profile" | "source" | "sessionId" | "taskId">): string =>
  prefix(notice.profile, notice.source, notice.sessionId) +
  hash([notice.profile, notice.source, notice.sessionId, notice.taskId]) +
  ".json";
const timerKey = (profile: string | undefined, sessionId: string): string =>
  JSON.stringify([profile ?? null, sessionId]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function readNotice(
  path: string,
  profile: string,
  id?: string,
  sessionId?: string,
): Notice | undefined {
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
    (notice.taskIds !== undefined &&
      (!Array.isArray(notice.taskIds) ||
        notice.taskIds.length === 0 ||
        !notice.taskIds.every((item) => typeof item === "string" && item.length > 0))) ||
    !notice.message ||
    join(profile, filename(notice)) !== path
  ) {
    return undefined;
  }
  return notice;
}

function persistNotice(
  id: string,
  source: CompletionSource,
  sessionId: string,
  completion: Completion,
): void {
  const profile = source.storageDir;
  const uniqueIds = [...new Set((completion.ids ?? []).filter(Boolean))];
  if (!profile || !sessionId || uniqueIds.length === 0) return;
  const sortedIds = uniqueIds.length > 1 ? [...uniqueIds].sort() : undefined;
  const taskId = sortedIds ? JSON.stringify(sortedIds) : uniqueIds[0]!;
  const { customType, content, display, details } = completion.message;
  const notice: Notice = {
    version: 1,
    profile,
    source: id,
    sessionId,
    taskId,
    ...(sortedIds ? { taskIds: sortedIds } : {}),
    message: { customType, content, display, details },
    retainReceipt: completion.retainReceipt,
  };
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
      if (name.endsWith(".claim") && age > CLAIM_STALE_MS)
        renameSync(path, path.replace(/\.claim$/, ".json"));
    } catch {
      // A read-only store keeps the file; the next flush tries again.
    }
  }
}

type Restored = { notice: Notice; claim: string };

function restoreNotices(id: string, source: CompletionSource, sessionId: string): Restored[] {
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

export function formatCompletionBatches<T extends CompletionTaskRef>(
  batch: readonly T[],
  adapter: CompletionFormatAdapter<T>,
): FormattedCompletionBatch<T>[] {
  if (batch.length === 0) return [];
  const cap = adapter.batchCapChars ?? DEFAULT_COMPLETION_BATCH_CAP_CHARS;
  const fullLimit = adapter.fullLimit ? adapter.fullLimit(batch, cap) : cap;
  let full = batch.length === 1 ? "" : (adapter.fullHeader?.(batch) ?? "");
  for (let index = 0; index < batch.length; index++) {
    const separator = batch.length > 1 && index > 0 ? adapter.fullSeparator : "";
    const formatted = adapter.formatFull(batch[index]!);
    if (full.length + separator.length + formatted.length > fullLimit) {
      return summarizeCompletionBatches(batch, adapter, cap);
    }
    full += separator + formatted;
  }
  return [{ content: full, tasks: [...batch], summarized: false }];
}

function summarizeCompletionBatches<T extends CompletionTaskRef>(
  batch: readonly T[],
  adapter: CompletionFormatAdapter<T>,
  cap: number,
): FormattedCompletionBatch<T>[] {
  const header = adapter.summaryHeader(batch);
  const limit = adapter.summaryLimit ? adapter.summaryLimit(batch, cap) : cap;
  const maxLineChars = Math.max(0, limit - header.length - 1);
  const messages: FormattedCompletionBatch<T>[] = [];
  let content = header;
  let tasks: T[] = [];
  for (const task of batch) {
    const line = adapter.formatSummaryLine(task, maxLineChars);
    if (tasks.length > 0 && content.length + line.length + 1 > limit) {
      messages.push({ content, tasks, summarized: true });
      content = header;
      tasks = [];
    }
    content += `\n${line}`;
    tasks.push(task);
  }
  if (tasks.length > 0) messages.push({ content, tasks, summarized: true });
  return messages;
}

function buildCompletions<T extends CompletionTaskRef>(
  batch: readonly T[],
  adapter: CompletionFormatAdapter<T>,
  onDelivered: (tasks: readonly T[]) => void,
): Completion[] {
  return formatCompletionBatches(batch, adapter).map((chunk) => {
    const { tasks } = chunk;
    const content = adapter.wrapContent ? adapter.wrapContent(chunk.content, tasks) : chunk.content;
    const project = chunk.summarized ? adapter.summaryDetails : adapter.details;
    return {
      ids: tasks.map((task) => task.id),
      message: {
        customType: adapter.customType,
        content,
        display: true,
        details: tasks.length === 1 ? project(tasks[0]!) : tasks.map(project),
      },
      ...(adapter.retainReceipt !== undefined ? { retainReceipt: adapter.retainReceipt } : {}),
      delivered: () => onDelivered(tasks),
    };
  });
}

function resolvePendingStore<T extends CompletionTaskRef>(
  pendingKey: symbol | PendingKeyConfig | undefined,
): { tasks: T[]; legacyAdopted: boolean; markLegacyAdopted: () => void } {
  if (!pendingKey) {
    let adopted = false;
    return {
      tasks: [],
      get legacyAdopted() {
        return adopted;
      },
      markLegacyAdopted() {
        adopted = true;
      },
    };
  }
  const config: PendingKeyConfig =
    typeof pendingKey === "symbol" ? { key: pendingKey, format: "array" } : pendingKey;
  const store = globalThis as unknown as Record<symbol, unknown>;
  const existing = store[config.key];
  if (config.format === "tasks") {
    let state: { tasks: T[]; legacyAdopted?: boolean };
    if (Array.isArray(existing)) {
      state = { tasks: existing as T[], legacyAdopted: true };
      store[config.key] = state;
    } else if (isRecord(existing) && Array.isArray(existing.tasks)) {
      state = existing as { tasks: T[]; legacyAdopted?: boolean };
    } else {
      state = { tasks: [] };
      store[config.key] = state;
    }
    return {
      tasks: state.tasks,
      get legacyAdopted() {
        return Boolean(state.legacyAdopted);
      },
      markLegacyAdopted() {
        state.legacyAdopted = true;
      },
    };
  }
  const tasks = Array.isArray(existing) ? (existing as T[]) : [];
  if (existing !== tasks) store[config.key] = tasks;
  let adopted = true;
  return {
    tasks,
    get legacyAdopted() {
      return adopted;
    },
    markLegacyAdopted() {
      adopted = true;
    },
  };
}

/** Creates an isolated delivery hub for tests, or wraps a pinned global state for /reload. */
export function createCompletionDeliveryHub(
  state: DeliveryState = { sources: new Map(), timers: new Map(), flushing: new Set() },
  isActive: () => boolean = () => true,
): CompletionDeliveryHub {
  const flushing = (state.flushing ??= new Set());
  const current = (id: string, source: CompletionSource): boolean =>
    isActive() && state.sources.get(id) === source;

  const cancel = (profile: string | undefined, sessionId: string): void => {
    const timerId = timerKey(profile, sessionId);
    clearTimeout(state.timers.get(timerId));
    state.timers.delete(timerId);
  };

  const scheduleFlush = (profile: string | undefined, sessionId: string, label: string): void => {
    const timerId = timerKey(profile, sessionId);
    if (state.timers.has(timerId)) return;
    const timer = setTimeout(() => {
      try {
        flush(profile, sessionId, true);
      } catch (error) {
        console.error(label, error);
      }
    }, 50);
    timer.unref?.();
    state.timers.set(timerId, timer);
  };

  const flush = (profile: string | undefined, sessionId: string, triggerTurn: boolean): void => {
    if (!isActive()) return;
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
      const batch: {
        id: string;
        source: CompletionSource;
        completion: Completion;
        callbacks: (() => void)[];
        claims: string[];
      }[] = [];
      for (const [id, source] of state.sources) {
        if (source.storageDir !== profile || source.sessionId() !== sessionId) continue;
        const covered = new Map<string, (typeof batch)[number]>();
        // Building the batch reaches into every source; one whose runtime was invalidated by a
        // reload used to abort the whole flush before anything was sent.
        let pending: Completion[];
        let notices: Restored[];
        try {
          pending = source.pending(sessionId);
          notices = restoreNotices(id, source, source.noticeKey?.(sessionId) ?? sessionId);
          for (const { claim, notice } of notices) claims.set(claim, notice.retainReceipt);
        } catch {
          continue;
        }
        for (const completion of pending) {
          const ids = [...new Set(completion.ids ?? [])];
          const previous = ids.map((taskId) => covered.get(taskId));
          if (previous.some(Boolean)) {
            const first = previous[0];
            if (!first || previous.some((entry) => entry !== first)) {
              throw new Error("overlapping completion groups cannot be delivered safely");
            }
            first.callbacks.push(completion.delivered);
            continue;
          }
          const entry = {
            id,
            source,
            completion,
            callbacks: [completion.delivered],
            claims: [] as string[],
          };
          batch.push(entry);
          for (const taskId of ids) covered.set(taskId, entry);
        }
        for (const { notice, claim } of notices) {
          const coveredIds = notice.taskIds ?? [notice.taskId];
          const matches = coveredIds.map((taskId) => covered.get(taskId));
          const first = matches[0];
          if (first && matches.every((entry) => entry === first)) {
            // The live message can cover several saved notices. Keep all of them until send succeeds.
            first.claims.push(claim);
            continue;
          }
          const entry = {
            id,
            source,
            completion: { message: notice.message, delivered: () => {} },
            callbacks: [],
            claims: [claim],
          };
          batch.push(entry);
          for (const taskId of coveredIds) {
            if (!covered.has(taskId)) covered.set(taskId, entry);
          }
        }
      }
      // Resolve which entries will actually be sent before deciding which one carries the
      // turn: a stale source is dropped from the batch, not allowed to abort it.
      const deliverable = batch.filter(
        (entry) => current(entry.id, entry.source) && entry.source.sessionId() === sessionId,
      );
      // Isolate failures per source, not per batch: one extension whose send throws must not
      // swallow another's notices. Inside one source the order still holds, and a failed entry
      // stops the rest of that source so its retry keeps the original sequence.
      const failed = new Set<string>();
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
    if (triggerTurn && sentAny && !triggerSent)
      scheduleFlush(profile, sessionId, "Could not retry a completion notice:");
  };

  const hub: CompletionDeliveryHub = {
    registerSource(id, source) {
      if (source.storageDir) source = { ...source, storageDir: resolve(source.storageDir) };
      state.sources.set(id, source);
      return {
        persist(sessionId: string, completion: Completion): void {
          if (current(id, source)) persistNotice(id, source, sessionId, completion);
        },
        persistMany(sessionId: string, completions: readonly Completion[]): void {
          if (!current(id, source)) return;
          for (const completion of completions) persistNotice(id, source, sessionId, completion);
        },
        flush(triggerTurn = true): void {
          const sessionId = source.sessionId();
          if (sessionId && current(id, source)) flush(source.storageDir, sessionId, triggerTurn);
        },
        schedule(): void {
          const sessionId = source.sessionId();
          if (!sessionId || !current(id, source)) return;
          scheduleFlush(source.storageDir, sessionId, "Could not deliver completion notices:");
        },
        cancel(): void {
          const sessionId = source.sessionId();
          if (sessionId && current(id, source)) cancel(source.storageDir, sessionId);
        },
      };
    },

    attach<T extends CompletionTaskRef>(
      options: Omit<ManagedCompletionOptions<T>, "hub">,
    ): ManagedCompletionController<T> {
      const {
        id,
        storageDir,
        pendingKey,
        format,
        pi,
        onDelivered,
        pendingOnSessionStart,
        adoptLegacy,
        onPersistError,
        onFlushError,
        hooks,
      } = options;
      const pendingStore = resolvePendingStore<T>(pendingKey);
      const pendingItems = pendingStore.tasks;
      let currentSessionId: string | null = null;
      let agentBusy = false;
      let startingDepth = 0;

      const send: CompletionSend =
        options.send ??
        ((message, sendOptions) => {
          if (!pi.sendMessage) throw new Error("Completion delivery is unavailable");
          pi.sendMessage(message, sendOptions);
        });

      const resolveSessionId = (
        ctx: any,
        reason: "start" | "switch" | "shutdown",
      ): string | null => {
        if (hooks?.resolveSessionId) return hooks.resolveSessionId(ctx, reason);
        return ctx?.sessionManager?.getSessionId?.() ?? null;
      };

      const matchesSession = (task: T, sessionId: string) =>
        options.noticeScope
          ? options.noticeScope.task(task) === options.noticeScope.current(sessionId)
          : task.parentSessionId === sessionId;

      const removeDelivered = (tasks: readonly T[]) => {
        for (const task of tasks) {
          onDelivered?.(task);
          const index = pendingItems.findIndex(
            (pending) => pending.id === task.id && pending.parentSessionId === task.parentSessionId,
          );
          if (index >= 0) pendingItems.splice(index, 1);
        }
      };

      const handle = hub.registerSource(id, {
        storageDir,
        sessionId: () => currentSessionId,
        noticeKey: options.noticeScope?.current,
        send,
        pending: (sessionId) =>
          buildCompletions(
            pendingItems.filter((task) => matchesSession(task, sessionId)),
            format,
            removeDelivered,
          ),
      });

      const flush = (triggerTurn = true): void => {
        try {
          handle.flush(triggerTurn);
        } catch (error) {
          onFlushError?.(error);
        }
      };

      const persistTask: ManagedCompletionController<T>["persistTask"] = (
        sessionId,
        task,
        persistOptions,
      ) => {
        try {
          const entry = buildCompletions([task], format, () => {})[0];
          if (!entry) return false;
          if (persistOptions?.useSummaryDetails !== false) {
            entry.message.details = format.summaryDetails(task);
          }
          if (persistOptions?.retainReceipt !== undefined) {
            entry.retainReceipt = persistOptions.retainReceipt;
          }
          handle.persist(options.noticeScope?.task(task) ?? sessionId, entry);
          return true;
        } catch (error) {
          if (persistOptions?.onError) persistOptions.onError(error);
          else onPersistError?.(task, error);
          return false;
        }
      };

      const enqueue = (task: T): boolean => {
        const index = pendingItems.findIndex(
          (pending) => pending.id === task.id && pending.parentSessionId === task.parentSessionId,
        );
        if (index >= 0) pendingItems[index] = task;
        else pendingItems.push(task);
        const persisted = persistTask(task.parentSessionId, task, { useSummaryDetails: true });
        if (
          startingDepth === 0 &&
          !agentBusy &&
          currentSessionId &&
          matchesSession(task, currentSessionId)
        ) {
          handle.schedule();
        }
        return persisted;
      };

      if (!pendingStore.legacyAdopted && adoptLegacy) {
        pendingStore.markLegacyAdopted();
        for (const task of adoptLegacy()) enqueue(task);
      }

      pi.on?.("agent_start", (event, ctx) => {
        handle.cancel();
        agentBusy = true;
        return hooks?.onAgentStart?.(event, ctx);
      });

      // A goal loop keeps `agentBusy` true across continuations and only settles when the
      // whole loop stops. Flush at each turn boundary so a finished task reaches the next
      // continuation instead of waiting for the goal to end.
      pi.on?.("turn_end", () => {
        flush();
      });

      pi.on?.("agent_settled", () => {
        agentBusy = false;
        flush();
      });

      pi.on?.("session_start", async (event, ctx) => {
        startingDepth++;
        agentBusy = false;
        const nextSessionId = resolveSessionId(ctx, "start");
        currentSessionId = nextSessionId;
        try {
          if (nextSessionId && pendingOnSessionStart) {
            for (const task of pendingOnSessionStart(nextSessionId)) enqueue(task);
          }
          await hooks?.onSessionStart?.(event, ctx);
        } finally {
          startingDepth--;
        }
        if (
          startingDepth === 0 &&
          !agentBusy &&
          currentSessionId &&
          currentSessionId === nextSessionId
        ) {
          handle.schedule();
        }
      });

      pi.on?.("session_switch", (event, ctx) => {
        handle.cancel();
        const nextSessionId = resolveSessionId(ctx, "switch");
        currentSessionId = nextSessionId;
        if (nextSessionId && pendingOnSessionStart) {
          for (const task of pendingOnSessionStart(nextSessionId)) enqueue(task);
        }
        const finishSwitch = () => {
          if (!agentBusy && currentSessionId && currentSessionId === nextSessionId) {
            handle.schedule();
          }
        };
        const result = hooks?.onSessionSwitch?.(event, ctx);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          return Promise.resolve(result).then(finishSwitch);
        }
        finishSwitch();
      });

      pi.on?.("session_shutdown", async (event, ctx) => {
        handle.cancel();
        const isReload = hooks?.isReloadShutdown
          ? hooks.isReloadShutdown(event)
          : isRecord(event) && event.reason === "reload";
        const sessionId = resolveSessionId(ctx, "shutdown");
        if (isReload) {
          await hooks?.onSessionShutdown?.(event, ctx, { isReload: true, sessionId, flush });
          flush(true);
          currentSessionId = null;
          return;
        }
        agentBusy = true;
        await hooks?.onSessionShutdown?.(event, ctx, { isReload: false, sessionId, flush });
        if (sessionId !== null && currentSessionId === sessionId) currentSessionId = null;
      });

      return {
        enqueue,
        persistTask,
        flush,
        schedule: () => handle.schedule(),
        cancel: () => handle.cancel(),
        sessionId: () => currentSessionId,
        setSessionId: (sessionId: string | null) => {
          currentSessionId = sessionId;
        },
        isBusy: () => agentBusy,
      };
    },

    dispose(): void {
      for (const timer of state.timers.values()) clearTimeout(timer);
      state.timers.clear();
      state.sources.clear();
      flushing.clear();
    },
  };

  return hub;
}

const DELIVERY_KEY = Symbol.for("pi-extensions.completion-delivery");
const globals = globalThis as unknown as Record<symbol, DeliveryState | undefined>;
const defaultState: DeliveryState = (globals[DELIVERY_KEY] ??= {
  sources: new Map(),
  timers: new Map(),
  flushing: new Set(),
});
const defaultHub = createCompletionDeliveryHub(
  defaultState,
  () => globals[DELIVERY_KEY] === defaultState,
);

export function registerCompletionSource(id: string, source: CompletionSource): CompletionHandle {
  return defaultHub.registerSource(id, source);
}

export function attachCompletionDelivery<T extends CompletionTaskRef>(
  options: ManagedCompletionOptions<T>,
): ManagedCompletionController<T> {
  return (options.hub ?? defaultHub).attach(options);
}
