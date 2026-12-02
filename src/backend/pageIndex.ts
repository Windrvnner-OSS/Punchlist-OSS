/**
 * One deal's word index in memory: for each document its title words, and for each of its pages how many words the
 * page has and how often it uses each word, as the index file's line wrote them (" word:count word:count ").
 *
 * Which pages use a word is looked up the first time that word is searched for, and remembered: building that for every
 * word at load took seconds on a large deal, and a search asks about only a few. A document read again gets new pages,
 * and its old pages are marked dead and skipped.
 */

/** one line of the index file: a document, its title words, and each of its pages' length and words */
export interface IndexLine { d: string; t: string; n: number[]; p: string[] }

export class DealPages {
  private readonly docs = new Map<string, { pages: number[]; title: Set<string> }>();
  private readonly owner: string[] = [];
  private readonly length: number[] = [];
  /** a dead page has no words */
  private readonly words: string[] = [];
  private live = 0;
  private readonly uses = new Map<string, Map<number, number>>();
  private readonly docCounts = new Map<string, number>();

  get documentCount(): number { return this.docs.size; }
  get pageCount(): number { return this.live; }
  has(docId: string): boolean { return this.docs.has(docId); }
  title(docId: string): Set<string> { return this.docs.get(docId)?.title ?? new Set(); }
  pagesOf(docId: string): number[] { return this.docs.get(docId)?.pages ?? []; }
  documentOf(page: number): string { return this.owner[page]; }
  lengthOf(page: number): number { return this.length[page]; }

  /** keep a document's pages; said again for a document already kept, it replaces them */
  put(line: IndexLine): void {
    for (const page of this.pagesOf(line.d)) {
      this.words[page] = '';
      this.live--;
    }
    const pages = line.p.map((words, i) => {
      this.owner.push(line.d);
      this.length.push(line.n[i] ?? 0);
      this.words.push(` ${words} `);
      this.live++;
      return this.owner.length - 1;
    });
    this.docs.set(line.d, { pages, title: new Set(line.t ? line.t.split(' ') : []) });
    this.uses.clear();
    this.docCounts.clear();
  }

  /** how often each live page uses a word, by page number */
  usesOf(word: string): Map<number, number> {
    const known = this.uses.get(word);
    if (known) return known;
    const found = new Map<number, number>();
    const key = ` ${word}:`;
    for (let page = 0; page < this.words.length; page++) {
      const text = this.words[page];
      const at = text.indexOf(key);
      if (at < 0) continue;
      const from = at + key.length;
      found.set(page, Number(text.slice(from, text.indexOf(' ', from))));
    }
    this.uses.set(word, found);
    return found;
  }

  /** how many documents use a word on at least one page */
  documentsUsing(word: string): number {
    let count = this.docCounts.get(word);
    if (count === undefined) {
      count = new Set([...this.usesOf(word).keys()].map((page) => this.owner[page])).size;
      this.docCounts.set(word, count);
    }
    return count;
  }
}
