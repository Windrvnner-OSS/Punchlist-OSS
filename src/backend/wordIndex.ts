/**
 * Each PC's own index of every word in a deal's documents. Nothing of it goes to
 * the shared folder: each PC reads the words of the files in its own copy of the data room.
 *
 * What is kept for a document: for each of its pages, how often the page uses each word of any length (filler words
 * left out, numbers kept, plurals folded, no word order) and how many words it has, and the document's title: the first
 * `limits.titleWords` words of its first page. A page is a PDF page; a file read as one text (Word, PowerPoint,
 * a spreadsheet) is one page.
 * Kept in this PC's local folder as one line per document in words6-<deal id>.jsonl, written once when the document is
 * read and never changed; a later line for the same document replaces an earlier one.
 *
 * How a document answers to some words: each word counts by how rare it is in the deal (BM25's idf), times 10 when it
 * is in the document's name or folder path and 4 when it is in the title (rare among documents), plus its best pages:
 * each page is scored by BM25's term weight for how often it uses a word (which grows with use and levels off near 2,
 * and holds no page's length against it), each word weighed by how rare it is among pages. A document adds up its
 * `PAGES_COUNTED` best pages, so a clause on one page of a long agreement counts as much as the same page of a short
 * document, and an agreement whose contents page names the clause as well as its text counts both.
 */
import { control } from '../control';
import type { Folder } from './logRepository';
import { DealPages, type IndexLine } from './pageIndex';
import { indexWords } from './words';

/** the version of the index file's rules: a file of another version is not read (the first version has no number) */
const INDEX_VERSION = 6;
/** BM25's usual constants: how soon repeated use levels off, and how much a long document's length is held against it */
const K1 = 1.2, B = 0.75;
/** the weights agreed for a match in the name or folder path, and in the title, against one body match */
export const WEIGHT = { name: 10, title: 4 } as const;
/** how much a page's length is held against it: not at all */
const PAGE_PENALTY = 0;
/** how many of a document's best pages its rank adds up (measured against one and three, #1102) */
export const PAGES_COUNTED = 2;

/** what the index keeps of one page's text (or of a text read as one page) */
export interface DocWords { counts: Map<string, number>; length: number; title: string[] }
/**
 * Count the words of a text. `first` is its first page, when the text has pages; otherwise the text's own start is the
 * title.
 */
export function countWords(text: string, first = text): DocWords {
  const tally = new WordTally();
  tally.add(text, first);
  return tally.words();
}
/** Count the words of each page of a document; the document's title is taken from the first page. */
export function countPages(pages: string[]): DocWords[] {
  return pages.map((page) => countWords(page));
}

/**
 * The words of a text counted a piece at a time, as `countWords` counts a whole text: the pieces' first words make the
 * title, unless `first` gives the text it is taken from.
 */
export class WordTally {
  private readonly counts = new Map<string, number>();
  private length = 0;
  private readonly title: string[] = [];

  add(text: string, first = text): void {
    for (const w of indexWords(text)) {
      this.counts.set(w, (this.counts.get(w) ?? 0) + 1);
      this.length++;
    }
    const { titleWords } = control.limits;
    for (const w of this.title.length < titleWords ? indexWords(first) : []) {
      if (this.title.length >= titleWords) break;
      if (!this.title.includes(w)) this.title.push(w);
    }
  }

  words(): DocWords {
    return { counts: this.counts, length: this.length, title: this.title };
  }
}

export interface WordIndex {
  /** whether this PC has read the words of this document */
  has(dealId: string, docId: string): boolean;
  /** whether this PC's index file for the deal, of the current version, exists */
  built(dealId: string): boolean;
  /** keep a document's pages (a text read as one page is given as it is); said again, it replaces them */
  add(dealId: string, docId: string, words: DocWords | DocWords[]): void;
  /**
   * How well each document answers to the words `q` (already as a search compares them), for every document given.
   * `named` is each document's name and folder path as words. A document the index has not read is scored on its name alone.
   * With `namedOnly`, every document is scored on `named` alone, each word still weighed by how rare it is in the deal.
   */
  score(dealId: string, q: Set<string>, docs: { docId: string; named: Set<string> }[], namedOnly?: boolean): Map<string, number>;
}

/** one thing scored: the words of its name, of its title, how often its body uses a word, and its length in words */
export interface Scored {
  id: string; named: Set<string>; title: Set<string>; tf: (w: string) => number; length: number;
}
/** what rarity and length are measured against: how many things there are, their mean length, how many use a word */
export interface Corpus { size: number; avgLength: number; docsWith: (w: string) => number }

/**
 * How well each thing answers to the words `q`, by BM25: each word counts by how rare it is in the corpus (its idf),
 * times `WEIGHT.name` in the name, `WEIGHT.title` in the title, and BM25's term weight for how often the body uses it.
 * The one scoring of every keyword search: documents through the index, and the findings and questions a chat searches.
 * `b` is how much a long thing's length is held against it: BM25's usual value unless a caller says otherwise.
 */
export function bm25(q: Set<string>, entries: Scored[], corpus: Corpus, b = B): Map<string, number> {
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
  let m = e.named.has(w) ? WEIGHT.name : 0;
  if (e.title.has(w)) m += WEIGHT.title;
  const tf = e.tf(w);
  if (tf) m += (tf * (K1 + 1)) / (tf + K1 * (1 - b + (b * e.length) / avgLength));
  return m;
}

const none = (): Set<string> => new Set();
type Given = { docId: string; named: Set<string> }[];

/** each document's name and title part: words in its name or path and its title, by their rarity among documents */
function nameScores(pages: DealPages, q: Set<string>, docs: Given, namedOnly: boolean): Map<string, number> {
  const entries = docs.map((d) => ({
    id: d.docId, named: d.named, title: namedOnly ? none() : pages.title(d.docId), tf: () => 0, length: 0,
  }));
  const corpus = {
    size: Math.max(pages.documentCount, docs.length, 1), avgLength: 1, docsWith: (w: string) => pages.documentsUsing(w),
  };
  return bm25(q, entries, corpus);
}

/** each document's best pages added up (`PAGES_COUNTED` of them), only for the pages that use a word asked for */
function bodyScores(pages: DealPages, q: Set<string>, docs: Given): Map<string, number> {
  const wanted = new Set(docs.map((d) => d.docId));
  const matching = new Set<number>();
  for (const w of q) {
    for (const page of pages.usesOf(w).keys()) {
      if (wanted.has(pages.documentOf(page))) matching.add(page);
    }
  }
  const entries = [...matching].map((page) => ({
    id: String(page), named: none(), title: none(), tf: (w: string) => pages.usesOf(w).get(page) ?? 0,
    length: pages.lengthOf(page),
  }));
  const corpus = { size: Math.max(pages.pageCount, 1), avgLength: 1, docsWith: (w: string) => pages.usesOf(w).size };
  const scored = bm25(q, entries, corpus, PAGE_PENALTY);
  const byDocument = new Map<string, number[]>();
  for (const [page, score] of scored) {
    const doc = pages.documentOf(Number(page));
    const list = byDocument.get(doc) ?? [];
    list.push(score);
    byDocument.set(doc, list);
  }
  const out = new Map<string, number>();
  for (const [doc, list] of byDocument) {
    // added smallest first, so equal evidence adds up equally
    const best = list.sort((x, y) => y - x).slice(0, PAGES_COUNTED).reverse();
    out.set(doc, best.reduce((sum, s) => sum + s, 0));
  }
  return out;
}

/**
 * Delete a deal's index files of older versions (`words<N>-<deal id>.jsonl`, #1683): they are never read again, and
 * each holds a copy of the deal's words. A file that cannot be removed now is tried at the next start.
 */
function removeOlderFiles(local: Folder, dealId: string): void {
  const ending = `-${dealId}.jsonl`;
  for (const name of local.list()) {
    const version = /^words(\d*)$/.exec(name.endsWith(ending) ? name.slice(0, -ending.length) : '');
    if (!version || Number(version[1] || 1) >= INDEX_VERSION) continue;
    try { local.remove?.(name); } catch { /* removed at the next start */ }
  }
}

export function wordIndex(local: Folder): WordIndex {
  const deals = new Map<string, DealPages>();
  // the name carries the index's version: an index built under older rules is not read, so each document is read again
  // (words6: pages are kept; words5: read again once words no longer keep combining marks; words3 saved most-used
  // words, #1147)
  const file = (dealId: string) => `words${INDEX_VERSION}-${dealId}.jsonl`;
  const of = (dealId: string): DealPages => {
    let pages = deals.get(dealId);
    if (pages) return pages;
    pages = new DealPages();
    deals.set(dealId, pages);
    removeOlderFiles(local, dealId);
    for (const line of (local.read(file(dealId)) ?? '').split('\n')) {
      if (!line.trim()) continue;
      // a line cut short when the PC stopped: that document is read again
      try { pages.put(JSON.parse(line) as IndexLine); } catch { /* read again later */ }
    }
    return pages;
  };
  return {
    has: (dealId, docId) => of(dealId).has(docId),
    built: (dealId) => local.list().includes(file(dealId)),
    add(dealId, docId, words) {
      const pages = Array.isArray(words) ? words : [words];
      const line: IndexLine = {
        d: docId, t: (pages[0]?.title ?? []).join(' '), n: pages.map((p) => p.length),
        p: pages.map((p) => [...p.counts].map(([w, n]) => `${w}:${n}`).join(' ')),
      };
      local.append(file(dealId), `${JSON.stringify(line)}\n`);
      of(dealId).put(line);
    },
    score(dealId, q, docs, namedOnly = false) {
      const pages = of(dealId);
      const out = nameScores(pages, q, docs, namedOnly);
      if (namedOnly) return out;
      for (const [doc, body] of bodyScores(pages, q, docs)) out.set(doc, (out.get(doc) ?? 0) + body);
      return out;
    },
  };
}
