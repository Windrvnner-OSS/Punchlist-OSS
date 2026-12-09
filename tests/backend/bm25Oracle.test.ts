import { expect, it, vi } from 'vitest';
import { bm25 } from '../../src/backend/wordIndex';

// Keep the pre-hoist scorer as an independent reference for exact scores and key order.
interface Scored {
  id: string;
  named: Set<string>;
  title: Set<string>;
  tf: (word: string) => number;
  length: number;
}
/** what rarity and length are measured against: how many things there are, their mean length, how many use a word */
interface Corpus {
  size: number;
  avgLength: number;
  docsWith: (word: string) => number;
}

/**
 * How well each thing answers to the words `q`, by BM25: each word counts by how rare it is in the corpus (its idf),
 * times `10` in the name, `4` in the title, and BM25's term weight for how often the body uses it.
 * The one scoring of every keyword search: documents through the index, and the findings and questions a chat searches.
 * `b` is how much a long thing's length is held against it: BM25's usual value unless a caller says otherwise.
 */
function oldBm25(q: Set<string>, entries: Scored[], corpus: Corpus, b = 0.75): Map<string, number> {
  const idf = new Map<string, number>();
  for (const w of q) {
    const n = corpus.docsWith(w);
    idf.set(w, Math.log(1 + (corpus.size - n + 0.5) / (n + 0.5)));
  }
  const out = new Map<string, number>();
  for (const e of entries) {
    const terms = [...q].map((w) => weightOf(e, w, corpus.avgLength, b) * (idf.get(w) ?? 0));
    // added smallest first, so two things with the same evidence score the same whatever order the words were asked
    // in: a tie is decided by the ranking's own tie-break, never by rounding
    out.set(e.id, terms.sort((x, y) => x - y).reduce((sum, t) => sum + t, 0));
  }
  return out;
}

/** what one word is worth in one thing before its rarity: its name, its title, and its body's use of it */
function weightOf(e: Scored, w: string, avgLength: number, b: number): number {
  let m = e.named.has(w) ? 10 : 0;
  if (e.title.has(w)) m += 4;
  const tf = e.tf(w);
  if (tf) m += (tf * (1.2 + 1)) / (tf + 1.2 * (1 - b + (b * e.length) / avgLength));
  return m;
}

it('returns the exact old scores and key order on seeded random corpora', () => {
  let seed = 42;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
  const terms = ['loan', 'permit', 'lease', 'cash', 'debt', 'tax', 'absent'];
  for (let trial = 0; trial < 100; trial++) {
    const entries = Array.from({ length: random(40) }, (_, index) => {
      const named = new Set(terms.filter(() => random(3) === 0));
      const title = new Set(terms.filter(() => random(4) === 0));
      const counts = new Map(terms.map((word) => [word, random(5)]));
      const length = [...counts.values()].reduce((sum, count) => sum + count, 0);
      return { id: String(index), named, title, tf: (word: string) => counts.get(word) ?? 0, length };
    });
    const corpus = {
      size: entries.length, avgLength: 12, docsWith: (word: string) => entries.filter((entry) => entry.tf(word)).length,
    };
    const query = new Set((trial % 2 ? terms : [...terms].reverse()).filter(() => random(2)));
    for (const penalty of [0, 0.75]) {
      expect([...bm25(query, entries, corpus, penalty)]).toEqual([...oldBm25(query, entries, corpus, penalty)]);
    }
  }
});

it('iterates the query only once regardless of how many entries are scored', () => {
  const query = new Set(['permit']);
  const iterate = vi.spyOn(query, Symbol.iterator);
  const entry = { id: 'id', named: new Set<string>(), title: new Set<string>(), tf: () => 0, length: 0 };
  const corpus = { size: 20, avgLength: 1, docsWith: () => 0 };
  expect(bm25(query, Array.from({ length: 20 }, (_, index) => ({ ...entry, id: String(index) })), corpus).size)
    .toBe(20);
  expect(iterate).toHaveBeenCalledTimes(1);
});
