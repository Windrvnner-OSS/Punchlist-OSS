/**
 * The chat's search of the records the app holds (findings and the Q&A log): ranked by the same BM25 keyword scoring
 * as documents (wordIndex.ts `bm25`), with each record's words counted as the index counts a document's (paging a
 * ranking is domain/page.ts, #1102, #1091).
 */
import { bm25, countWords } from './wordIndex';

/**
 * The records that share a word with `q`, best first; equal scores keep the order given. A record's whole text is its
 * body: records have no name or title of their own to weigh. Rarity is counted over the records given.
 */
export function rankRecords<T>(
  records: T[], q: Set<string>, text: (x: T) => string, count = countWords,
): T[] {
  if (!q.size || !records.length) return [];
  const counted = records.map((x) => count(text(x)));
  const docsWith = new Map<string, number>();
  for (const w of q) docsWith.set(w, counted.filter((c) => c.counts.has(w)).length);
  const avgLength = counted.reduce((sum, c) => sum + c.length, 0) / records.length || 1;
  const corpus = { size: records.length, avgLength, docsWith: (w: string) => docsWith.get(w) ?? 0 };
  const none = new Set<string>();
  const entries = counted.map((c, i) => ({
    id: String(i), named: none, title: none, tf: (w: string) => c.counts.get(w) ?? 0, length: c.length,
  }));
  const scores = bm25(q, entries, corpus);
  const scored = records.map((x, i) => ({ x, score: scores.get(String(i)) ?? 0 })).filter((r) => r.score > 0);
  return scored.sort((a, b) => b.score - a.score).map((r) => r.x);
}

/** Reuse word counts across queries of the same fixed Q&A snapshot (#1961). */
export function recordWordCounts() {
  const known = new Map<string, ReturnType<typeof countWords>>();
  return (text: string) => {
    const counts = known.get(text) ?? countWords(text);
    known.set(text, counts);
    return counts;
  };
}
