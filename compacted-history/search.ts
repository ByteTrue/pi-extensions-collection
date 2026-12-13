export interface TranscriptEntry {
  role: "user" | "assistant" | "tool" | "thinking";
  text: string;
  /** True when compaction has already replaced this entry with the summary. */
  compacted: boolean;
}

export interface HistoryHit {
  group: "keyword" | "semantic";
  text: string;
}

export interface Embedder {
  /** Undefined while a local model is not ready yet. */
  embed(text: string): readonly number[] | undefined;
}

/** Characters of original text kept on either side of a keyword match. */
const SURROUNDING = 40;

/** A group never returns more than this many hits. */
const GROUP_CAP = 4;

/** Cosine similarity at or above this counts as a semantic match. */
const SEMANTIC_MIN = 0.5;

/** Characters per embedded chunk. Short enough for the embedding model's input. */
const CHUNK_CHARS = 200;

/** Overlap so a phrase on a chunk boundary is still embedded whole in one chunk. */
const CHUNK_OVERLAP = 40;

const REGEXP_SPECIALS = "\\^$.*+?()[]{}|";

function escapeRegExp(value: string): string {
  let out = "";
  for (const char of value) {
    out += REGEXP_SPECIALS.includes(char) ? "\\" + char : char;
  }
  return out;
}

/** Open slots stay with the earlier matches, and the latest match is always kept. */
function capHits(hits: HistoryHit[]): HistoryHit[] {
  if (hits.length <= GROUP_CAP) return hits;
  const earliest = hits[0]!;
  const latest = hits[hits.length - 1]!;
  const middle = hits.slice(1, -1).slice(0, GROUP_CAP - 2);
  return [earliest, ...middle, latest];
}

function windows(text: string, query: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(escapeRegExp(query), "gi");
  for (const match of text.matchAll(pattern)) {
    const at = match.index;
    const matched = match[0];
    if (at === undefined || matched.length === 0) continue;
    const start = Math.max(0, at - SURROUNDING);
    const end = Math.min(text.length, at + matched.length + SURROUNDING);
    found.push(text.slice(start, end));
  }
  return found;
}

function cosine(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index++) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function inCompactedHistory(entry: TranscriptEntry): boolean {
  return entry.compacted && (entry.role === "user" || entry.role === "assistant");
}

function chunks(text: string): string[] {
  if (text.length <= CHUNK_CHARS) return [text];
  const parts: string[] = [];
  const step = CHUNK_CHARS - CHUNK_OVERLAP;
  for (let start = 0; start < text.length; start += step) {
    parts.push(text.slice(start, start + CHUNK_CHARS));
    if (start + CHUNK_CHARS >= text.length) break;
  }
  return parts;
}

function semanticHits(entries: TranscriptEntry[], query: string, embedder: Embedder): HistoryHit[] {
  const queryVector = embedder.embed(query);
  if (!queryVector) return [];
  const hits: HistoryHit[] = [];
  for (const entry of entries) {
    if (!inCompactedHistory(entry)) continue;
    for (const chunk of chunks(entry.text)) {
      const vector = embedder.embed(chunk);
    if (!vector || cosine(queryVector, vector) < SEMANTIC_MIN) continue;
      hits.push({ group: "semantic", text: chunk });
    }
  }
  return capHits(hits);
}

/** One keyword hit per match, plus semantic hits for passages the embedder places near the query. */
export function searchCompactedHistory(
  entries: TranscriptEntry[],
  query: string,
  embedder?: Embedder,
): { keyword: HistoryHit[]; semantic: HistoryHit[] } {
  if (query.trim().length === 0) return { keyword: [], semantic: [] };
  const keyword: HistoryHit[] = [];
  for (const entry of entries) {
    if (!inCompactedHistory(entry)) continue;
    for (const text of windows(entry.text, query)) keyword.push({ group: "keyword", text });
  }
  return {
    keyword: capHits(keyword),
    semantic: embedder ? semanticHits(entries, query, embedder) : [],
  };
}

export interface StoredChunkSnapshot {
  text: string;
  vector: number[];
}

export interface HistoryBranchSnapshot {
  branch: string;
  entries: TranscriptEntry[];
  chunks: StoredChunkSnapshot[];
}

export interface HistorySnapshot {
  version: 1;
  branches: HistoryBranchSnapshot[];
}

export interface HistoryIndex {
  add(branch: string, entries: TranscriptEntry[]): void;
  search(branch: string, query: string, queryVector?: readonly number[]): { keyword: HistoryHit[]; semantic: HistoryHit[] };
  /** Embed stored text that does not yet have a vector. Stops if `embed` is not ready. */
  backfill(branch: string, embed: (text: string) => Promise<readonly number[] | undefined>): Promise<void>;
  snapshot(): HistorySnapshot;
  restore(snapshot: HistorySnapshot): void;
}

interface StoredChunk {
  text: string;
  vector: readonly number[];
}

function semanticFromVectors(stored: readonly StoredChunk[], queryVector: readonly number[]): HistoryHit[] {
  const hits: HistoryHit[] = [];
  for (const chunk of stored) {
    if (cosine(queryVector, chunk.vector) < SEMANTIC_MIN) continue;
    hits.push({ group: "semantic", text: chunk.text });
  }
  return capHits(hits);
}

/** Compacted History for one session: later compactions append, and search reads one branch. */
export function createHistoryIndex(embedder?: Embedder): HistoryIndex {
  const entries = new Map<string, TranscriptEntry[]>();
  const chunksByBranch = new Map<string, StoredChunk[]>();
  const backfills = new Map<string, Promise<void>>();

  async function fill(branch: string, embed: Parameters<HistoryIndex["backfill"]>[1]) {
    const stored = chunksByBranch.get(branch) ?? [];
    chunksByBranch.set(branch, stored);
    // Reuse vectors by text, but retain a hit for each occurrence in transcript order.
    const vectors = new Map(stored.map(({ text, vector }) => [text, vector]));
    let position = 0;
    for (const entry of entries.get(branch) ?? []) {
      if (!inCompactedHistory(entry)) continue;
      for (const text of chunks(entry.text)) {
        if (stored[position]?.text !== text) {
          const vector = vectors.get(text) ?? await embed(text);
          if (!vector) return;
          vectors.set(text, vector);
          stored[position] = { text, vector };
        }
        position++;
      }
    }
    stored.length = position;
  }

  return {
    add(branch, incoming) {
      const stored = entries.get(branch) ?? [];
      stored.push(...incoming);
      entries.set(branch, stored);
      if (!embedder) return;
      const storedChunks = chunksByBranch.get(branch) ?? [];
      for (const entry of incoming) {
        if (!inCompactedHistory(entry)) continue;
        for (const text of chunks(entry.text)) {
          const vector = embedder.embed(text);
          if (vector) storedChunks.push({ text, vector });
        }
      }
      chunksByBranch.set(branch, storedChunks);
    },
    search(branch, query, queryVector) {
      const keyword = searchCompactedHistory(entries.get(branch) ?? [], query).keyword;
      if (query.trim().length === 0) return { keyword, semantic: [] };
      const vector = queryVector ?? embedder?.embed(query);
      if (!vector) return { keyword, semantic: [] };
      return { keyword, semantic: semanticFromVectors(chunksByBranch.get(branch) ?? [], vector) };
    },
    async backfill(branch, embed) {
      const previous = backfills.get(branch) ?? Promise.resolve();
      const run = () => fill(branch, embed);
      const work = previous.then(run, run);
      backfills.set(branch, work);
      try {
        await work;
      } finally {
        if (backfills.get(branch) === work) backfills.delete(branch);
      }
    },
    snapshot() {
      const names = new Set([...entries.keys(), ...chunksByBranch.keys()]);
      return {
        version: 1 as const,
        branches: [...names].map((branch) => ({
          branch,
          entries: (entries.get(branch) ?? []).map((entry) => ({ ...entry })),
          chunks: (chunksByBranch.get(branch) ?? []).map((chunk) => ({
            text: chunk.text,
            vector: [...chunk.vector],
          })),
        })),
      };
    },
    restore(snapshot) {
      entries.clear();
      chunksByBranch.clear();
      for (const branch of snapshot.branches) {
        entries.set(branch.branch, branch.entries.map((entry) => ({ ...entry })));
        chunksByBranch.set(
          branch.branch,
          branch.chunks.map((chunk) => ({ text: chunk.text, vector: [...chunk.vector] })),
        );
      }
    },
  };
}
