import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
  createDeferredEmbedder,
  loadQuantizedEmbedder,
  markSemanticModelInstalled,
  semanticModelInstalled,
  type DeferredEmbedder,
} from "./local-model.js";
import {
  createHistoryIndex,
  type Embedder,
  type HistoryIndex,
  type HistorySnapshot,
  type TranscriptEntry,
} from "./search.js";

export const SEARCH_TOOL = "search_compacted_history";
export const SETUP_COMMAND = "compacted-history-setup";
export const REMINDER_SECTION = "compacted-history";

const REMINDER = "Earlier original text is still available through search_compacted_history.";

export interface HistoryFiles {
  read(path: string): string | undefined;
  write(path: string, contents: string): void;
}

export const nodeFiles: HistoryFiles = {
  read(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  write(path, contents) {
    writeFileSync(path, contents);
  },
};

export interface CompactedHistoryDeps {
  embedder?: Embedder;
  files?: HistoryFiles;
  /** Observes work that continues after compaction, such as embedding once the model has loaded. */
  onBackground?: (work: Promise<void>) => void;
}

function isDeferred(embedder: Embedder | undefined): embedder is DeferredEmbedder {
  return !!embedder && typeof (embedder as DeferredEmbedder).ensure === "function";
}

function sidecar(sessionFile: string): string {
  return sessionFile + ".compacted-history.json";
}

type CoveredMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

/** Spoken text only. Thinking blocks and tool calls are different content types, so they cannot be read as text. */
function spokenText(message: CoveredMessage): string {
  if (message.role === "user") {
    return typeof message.content === "string"
      ? message.content
      : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  }
  if (message.role !== "assistant") return "";
  return message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
}

function entriesFrom(messages: readonly CoveredMessage[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = spokenText(message);
    if (text.trim().length === 0) continue;
    entries.push({ role: message.role, text, compacted: true });
  }
  return entries;
}

function formatGroup(label: string, hits: { text: string }[]): string {
  if (hits.length === 0) return label + "\n(none)";
  return label + "\n" + hits.map((hit) => "- " + hit.text).join("\n");
}

export function registerCompactedHistory(pi: ExtensionAPI, deps: CompactedHistoryDeps = {}): void {
  const files = deps.files ?? nodeFiles;
  const embedder = deps.embedder;
  let index: HistoryIndex = createHistoryIndex(embedder);
  let sessionId = "";
  let sessionFile: string | undefined;
  let pending: TranscriptEntry[] = [];
  let remind = false;

  function bind(ctx: ExtensionContext) {
    sessionId = ctx.sessionManager.getSessionId();
    sessionFile = ctx.sessionManager.getSessionFile();
  }

  function persist() {
    if (!sessionFile) return;
    files.write(sidecar(sessionFile), JSON.stringify(index.snapshot()));
  }

  function load() {
    index = createHistoryIndex(embedder);
    if (!sessionFile) return;
    const raw = files.read(sidecar(sessionFile));
    if (!raw) return;
    try {
      index.restore(JSON.parse(raw) as HistorySnapshot);
    } catch {
      index = createHistoryIndex(embedder);
    }
  }

  function scheduleBackfill() {
    if (!isDeferred(embedder) || !embedder.installed()) return;
    embedder.ensure();
    const target = index;
    const branch = sessionId;
    const work = embedder.settled().then(async () => {
      if (!embedder.ready() || index !== target) return;
      await target.backfill(branch, (text) => embedder.store(text, "passage"));
      if (index === target && sessionId === branch) persist();
    });
    deps.onBackground?.(work);
  }

  pi.registerTool({
    name: SEARCH_TOOL,
    label: "Search Compacted History",
    description:
      "Search the original user and assistant text that compaction replaced with a summary. Returns keyword matches. Semantic matches are included only after /compacted-history-setup has downloaded the local model.",
    promptSnippet: "Search original text that compaction replaced.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are looking for, in the words you have." },
      },
      required: ["query"],
      additionalProperties: false,
    } as unknown as TSchema,
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      bind(ctx);
      const query = typeof (params as { query?: unknown }).query === "string" ? (params as { query: string }).query : "";
      const deferred = isDeferred(embedder) ? embedder : undefined;
      const semanticOn = deferred ? deferred.installed() : Boolean(embedder);
      let queryVector: readonly number[] | undefined;
      if (deferred && semanticOn) {
        if (deferred.ready()) queryVector = await deferred.store(query, "query");
        else deferred.ensure();
      }
      const found = index.search(sessionId, query, queryVector);
      const keyword = found.keyword.map((hit) => hit.text);
      const text = semanticOn
        ? formatGroup("Keyword", found.keyword) + "\n\n" + formatGroup("Semantic", found.semantic)
        : formatGroup("Keyword", found.keyword);
      return {
        content: [{ type: "text" as const, text }],
        details: semanticOn ? { keyword, semantic: found.semantic.map((hit) => hit.text) } : { keyword },
      };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    bind(ctx);
    remind = false;
    load();
    // A previous session may have closed after saving text but before embedding it.
    if (isDeferred(embedder) && index.snapshot().branches.some((branch) => branch.branch === sessionId && branch.entries.length > 0)) {
      scheduleBackfill();
    }
  });

  pi.on("session_before_compact", (event, ctx) => {
    bind(ctx);
    pending = [
      ...entriesFrom(event.preparation.messagesToSummarize),
      ...entriesFrom(event.preparation.turnPrefixMessages),
    ];
  });

  pi.on("session_compact", (_event, ctx) => {
    bind(ctx);
    const added = pending;
    pending = [];
    if (added.length > 0) index.add(sessionId, added);
    remind = true;
    persist();
    if (added.length > 0) scheduleBackfill();
  });

  pi.on("session_compact_failed", () => {
    pending = [];
  });

  pi.registerCommand(SETUP_COMMAND, {
    description: "Download the local semantic model for Compacted History. Until this is done, search is keyword only.",
    handler: async (_args, ctx) => {
      if (semanticModelInstalled()) {
        ctx.ui.notify("Semantic model is already installed.", "info");
        if (isDeferred(embedder)) embedder.ensure();
        return;
      }
      ctx.ui.notify("Downloading the semantic model. This can take a few minutes.", "info");
      try {
        await loadQuantizedEmbedder(true);
        markSemanticModelInstalled();
        if (isDeferred(embedder)) embedder.ensure();
        ctx.ui.notify("Semantic model is ready. Later searches can use meaning as well as keywords.", "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Could not download the semantic model: ${message}`, "error");
      }
    },
  });

  pi.on("before_agent_start", (event) => {
    const sections = event.systemPromptOptions.sections;
    if (remind) {
      sections[REMINDER_SECTION] = REMINDER;
      remind = false;
    } else {
      delete sections[REMINDER_SECTION];
    }
  });
}

export default function compactedHistory(pi: ExtensionAPI): void {
  registerCompactedHistory(pi, {
    embedder: createDeferredEmbedder(() => loadQuantizedEmbedder(false), { installed: semanticModelInstalled }),
  });
}
