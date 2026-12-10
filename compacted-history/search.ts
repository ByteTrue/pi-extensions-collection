export interface TranscriptEntry {
  role: "user" | "assistant" | "tool" | "thinking";
  text: string;
  covered: boolean;
}

export interface HistoryHit {
  group: "keyword";
  text: string;
}

/** Characters of original text kept on either side of a keyword match. */
const SURROUNDING = 40;

/** A keyword group never returns more than this many hits. */
const KEYWORD_CAP = 4;

interface Candidate {
  hit: HistoryHit;
  index: number;
  strength: number;
}

function occurrences(text: string, query: string): number {
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

/** Keep the earliest and latest, then fill the remaining slots by strength. */
function capKeywordHits(candidates: Candidate[]): HistoryHit[] {
  if (candidates.length <= KEYWORD_CAP) return candidates.map((candidate) => candidate.hit);
  const earliest = candidates[0]!;
  const latest = candidates[candidates.length - 1]!;
  const middle = candidates.slice(1, -1);
  middle.sort((a, b) => b.strength - a.strength || a.index - b.index);
  const chosen = [earliest, latest, ...middle.slice(0, KEYWORD_CAP - 2)];
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map((candidate) => candidate.hit);
}

/** One hit per matching entry: the first match, with a little original text around it. */
export function searchCompactedHistory(
  entries: TranscriptEntry[],
  query: string,
): { keyword: HistoryHit[] } {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return { keyword: [] };
  const candidates: Candidate[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!entry.covered || (entry.role !== "user" && entry.role !== "assistant")) continue;
    const at = entry.text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const start = Math.max(0, at - SURROUNDING);
    const end = Math.min(entry.text.length, at + needle.length + SURROUNDING);
    candidates.push({
      index,
      strength: occurrences(entry.text, needle),
      hit: { group: "keyword", text: entry.text.slice(start, end) },
    });
  }
  return { keyword: capKeywordHits(candidates) };
}
