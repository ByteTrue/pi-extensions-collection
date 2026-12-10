import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { createDeferredEmbedder, loadQuantizedEmbedder, type DeferredEmbedder } from "./local-model.js";
import {
  createHistoryIndex,
  type Embedder,
  type HistoryIndex,
  type HistorySnapshot,
  type TranscriptEntry,
} from "./search.js";

export const SEARCH_TOOL = "search_compacted_history";
export const REMINDER_SECTION = "compacted-history";

const REMINDER = "Earlier original text is still available through search_compacted_history.";

export interface HistoryFiles {
  read(path: string): string | undefined;
  write(path: string, contents: string): void;
}

const nodeFiles: HistoryFiles = {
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

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const record = part as { type?: string; text?: string };
      if (record.type === "thinking" || record.type === "toolCall") return "";
      return typeof record.text === "string" ? record.text : "";
    })
    .join("");
}

function entriesFrom(messages: unknown): TranscriptEntry[] {
  if (!Array.isArray(messages)) return [];
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const record = message as { role?: string; content?: unknown };
    if (record.role !== "user" && record.role !== "assistant") continue;
    const text = contentText(record.content);
    if (text.trim().length === 0) continue;
    entries.push({ role: record.role, text, compacted: true });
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

  pi.registerTool({
    name: SEARCH_TOOL,
    label: "Search Compacted History",
    description:
      "Search the original user and assistant text that compaction replaced with a summary. Use this when you are unsure what was said earlier. Returns a keyword group and a semantic group.",
    promptSnippet: "Search original text that compaction replaced.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are looking for, in the words you have." },
      },
      required: ["query"],
    } as unknown as TSchema,
    executionMode: "parallel",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      bind(ctx);
      const query = typeof (params as { query?: unknown }).query === "string" ? (params as { query: string }).query : "";
      let queryVector: readonly number[] | undefined;
      if (isDeferred(embedder)) {
        if (embedder.ready()) queryVector = await embedder.store(query, "query");
        else embedder.ensure();
      }
      const found = index.search(sessionId, query, queryVector);
      return {
        content: [{ type: "text" as const, text: formatGroup("Keyword", found.keyword) + "\n\n" + formatGroup("Semantic", found.semantic) }],
        details: {
          keyword: found.keyword.map((hit) => hit.text),
          semantic: found.semantic.map((hit) => hit.text),
        },
      };
    },
  });

  pi.on("session_start", (_event, ctx) => {
    bind(ctx);
    remind = false;
    load();
    if (isDeferred(embedder) && index.snapshot().branches.some((branch) => branch.chunks.length > 0)) {
      embedder.ensure();
    }
  });

  pi.on("session_before_compact", (event, ctx) => {
    bind(ctx);
    const preparation = event.preparation as { messagesToSummarize?: unknown; turnPrefixMessages?: unknown };
    pending = [...entriesFrom(preparation.messagesToSummarize), ...entriesFrom(preparation.turnPrefixMessages)];
  });

  pi.on("session_compact", (_event, ctx) => {
    bind(ctx);
    const added = pending;
    pending = [];
    if (added.length > 0) index.add(sessionId, added);
    remind = true;
    persist();
    if (!isDeferred(embedder) || added.length === 0) return;
    embedder.ensure();
    const work = embedder.settled().then(async () => {
      if (!embedder.ready()) return;
      await index.backfill(sessionId, (text) => embedder.store(text, "passage"));
      persist();
    });
    deps.onBackground?.(work);
  });

  pi.on("session_compact_failed", () => {
    pending = [];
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
  registerCompactedHistory(pi, { embedder: createDeferredEmbedder(loadQuantizedEmbedder) });
}
