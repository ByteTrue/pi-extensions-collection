export interface TranscriptEntry {
  role: "user" | "assistant" | "tool" | "thinking";
  text: string;
  /** True when compaction has already replaced this entry with the summary. */
  compacted: boolean;
}

export interface HistoryHit {
  group: "keyword";
  text: string;
}

/** Characters of original text kept on either side of a keyword match. */
const SURROUNDING = 40;

/** A keyword group never returns more than this many hits. */
const KEYWORD_CAP = 4;

const REGEXP_SPECIALS = "\\^$.*+?()[]{}|";

function escapeRegExp(value: string): string {
  let out = "";
  for (const char of value) {
    out += REGEXP_SPECIALS.includes(char) ? "\\" + char : char;
  }
  return out;
}

/** Keyword matches are equally strong, so open slots stay with the earlier matches and the latest is always kept. */
function capKeywordHits(hits: HistoryHit[]): HistoryHit[] {
  if (hits.length <= KEYWORD_CAP) return hits;
  const earliest = hits[0]!;
  const latest = hits[hits.length - 1]!;
  const middle = hits.slice(1, -1).slice(0, KEYWORD_CAP - 2);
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

/** One hit per match, using the original text around that match. */
export function searchCompactedHistory(
  entries: TranscriptEntry[],
  query: string,
): { keyword: HistoryHit[] } {
  if (query.trim().length === 0) return { keyword: [] };
  const keyword: HistoryHit[] = [];
  for (const entry of entries) {
    if (!entry.compacted || (entry.role !== "user" && entry.role !== "assistant")) continue;
    for (const text of windows(entry.text, query)) keyword.push({ group: "keyword", text });
  }
  return { keyword: capKeywordHits(keyword) };
}
