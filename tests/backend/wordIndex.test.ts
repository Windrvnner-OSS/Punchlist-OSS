// @vitest-environment node
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { wordIndex, countWords, countPages, bm25, WEIGHT, PAGES_COUNTED } from '../../src/backend/wordIndex';
import { control } from '../../src/control';
import { tokens, fold } from '../../src/backend/words';

const roots: string[] = []; afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const dir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'words-')); roots.push(d); return d; };
const q = (t: string) => new Set(tokens(t).map(fold));
const named = (docId: string, name: string) => ({ docId, named: q(name) });

describe("each PC's word index", () => {
  it('counts every word, numbers included, not filler words, folds plurals, and takes the title from page one', () => {
    const text = 'The Permits were granted. Permit 12 of 2026 covers air emissions.';
    const w = countWords(text, 'Environmental Permit Schedule');
    expect(Object.fromEntries(w.counts))
      .toEqual({ permit: 2, granted: 1, '12': 1, '2026': 1, cover: 1, air: 1, emission: 1 });
    expect(w.length).toBe(8);
    expect(w.title).toEqual(['environmental', 'permit', 'schedule']);
    const words = Array.from(
      { length: 60 },
      (_, i) => `word${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
    );
    expect(countWords(words.join(' ')).title.length).toBe(control.limits.titleWords);
  });
  it('counts a word or number of any length, leaving out only the filler words', () => {
    const w = countWords('Schedule B lists item 5 and item 12.');
    expect(Object.fromEntries(w.counts)).toEqual({ schedule: 1, b: 1, list: 1, item: 2, '5': 1, '12': 1 });
  });
  it('scores documents with the same evidence the same, whatever order the words were asked in', () => {
    const ix = wordIndex(nodeFolder(dir()));
    const docs = Array.from({ length: 12 }, (_, i) => `Agreement ${i}`);
    for (const [i, name] of docs.entries()) ix.add('d', `doc${i}`, countWords(`${name} is signed.`, name));
    const files = docs.map((name, i) => named(`doc${i}`, name));
    // each document's own number sits at a different place among the other words asked about
    const words = docs.flatMap((_, i) => [
      String(i), ...(i % 4 === 1 ? ['agreement'] : []), ...(i % 5 === 2 ? ['signed'] : []),
    ]);
    const ask = q(words.join(' '));
    const scores = [...ix.score('d', ask, files).values()];
    expect(new Set(scores).size).toBe(1);
  });
  it('ranks a match in the name above the title, and the title above the body, by the agreed weights', () => {
    const ix = wordIndex(nodeFolder(dir()));
    ix.add('d', 'body', countWords('Introduction. '.repeat(40) + 'The lock-up applies. The lock-up test is the DSCR lock-up.', 'Introduction'));
    ix.add('d', 'title', countWords('Lock-up provisions. Other matters follow.', 'Lock-up provisions'));
    ix.add('d', 'name', countWords('Other matters entirely.', 'Other matters'));
    ix.add('d', 'none', countWords('Nothing relevant here at all.', 'Nothing'));
    const s = ix.score('d', q('lock-up'), [named('body', 'Agreement.pdf'), named('title', 'Schedule.pdf'), named('name', 'Lock-up letter.pdf'), named('none', 'Notes.pdf')]);
    expect(s.get('name')).toBeGreaterThan(s.get('title')!); expect(s.get('title')).toBeGreaterThan(s.get('body')!); expect(s.get('body')).toBeGreaterThan(0); expect(s.get('none')).toBe(0);
    // scored on the given words alone: the title and body the index holds are left out
    const only = ix.score('d', q('lock-up'), [named('body', 'Agreement.pdf'), named('name', 'Lock-up letter.pdf')], true);
    expect(only.get('body')).toBe(0); expect(only.get('name')).toBeCloseTo(s.get('name')!);
  });
  it('weighs a rare word above a common one, and scores a document it has not read on its name alone', () => {
    const ix = wordIndex(nodeFolder(dir()));
    for (let i = 0; i < 5; i++) ix.add('d', `p${i}`, countWords(`The project agreement number ${i}.`));
    ix.add('d', 'rare', countWords('The project insurance certificate.'));
    const s = ix.score('d', q('project insurance'), [named('p0', 'a.pdf'), named('rare', 'b.pdf'), named('unread', 'Insurance certificate.pdf')]);
    expect(s.get('rare')).toBeGreaterThan(s.get('p0')!); expect(s.get('unread')).toBeGreaterThan(0);
    expect(ix.has('d', 'rare')).toBe(true); expect(ix.has('d', 'unread')).toBe(false); expect(ix.has('other', 'rare')).toBe(false);
  });
  it('is kept on this PC, read back after a restart, and a document read again replaces its old words', () => {
    const d = dir(); const a = wordIndex(nodeFolder(d));
    a.add('deal', 'x', countWords('Turbine supply agreement.')); a.add('deal', 'x', countWords('Operation and maintenance agreement.'));
    expect(fs.readdirSync(d)).toEqual(['words6-deal.jsonl']);
    const b = wordIndex(nodeFolder(d)); expect(b.has('deal', 'x')).toBe(true);
    expect(b.score('deal', q('turbine'), [named('x', 'x.pdf')]).get('x')).toBe(0);
    expect(b.score('deal', q('maintenance'), [named('x', 'x.pdf')]).get('x')).toBeGreaterThan(0);
    fs.appendFileSync(path.join(d, 'words6-deal.jsonl'), '{"d":"y","n":3,"t":"');
    expect(wordIndex(nodeFolder(d)).has('deal', 'y')).toBe(false);   // a line cut short is read again later
  });
  it('does not read an index built under older rules, so each document is read again', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'words-deal.jsonl'), '{"d":"x","n":1,"t":"","w":"turbine:1"}\n');
    // words2: built before a document's most-used words kept numbers and single letters (#1147)
    fs.writeFileSync(path.join(d, 'words2-deal.jsonl'), '{"d":"y","n":1,"t":"","w":"turbine:1"}\n');
    const ix = wordIndex(nodeFolder(d));
    expect([ix.has('deal', 'x'), ix.has('deal', 'y')]).toEqual([false, false]);
  });
  it('does not read a words5 index (whole-document counts, #1147)', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'words5-deal.jsonl'), '{"d":"x","n":1,"t":"","w":"turbine:1"}\n');
    expect(wordIndex(nodeFolder(d)).has('deal', 'x')).toBe(false);
  });
  it('removes the index files of older versions of a deal it opens, and not a newer version’s', () => {
    const d = dir();
    const old = ['words', 'words2', 'words3', 'words4', 'words5'].map((version) => `${version}-deal.jsonl`);
    const kept = [
      'words6-other.jsonl', 'words5-other.jsonl', 'words5-x-deal.jsonl', 'notes-deal.jsonl', 'deal.jsonl',
      'words7-deal.jsonl',
    ];
    for (const name of [...old, ...kept]) fs.writeFileSync(path.join(d, name), '');
    const ix = wordIndex(nodeFolder(d));
    ix.add('deal', 'x', countWords('Turbine supply agreement.'));
    expect(fs.readdirSync(d).sort()).toEqual([...kept, 'words6-deal.jsonl'].sort());
    expect(ix.has('deal', 'x')).toBe(true);
  });
  it('keeps working when an old index file cannot be removed', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'words5-deal.jsonl'), '');
    const folder = { ...nodeFolder(d), remove: () => { throw new Error('EPERM'); } };
    const ix = wordIndex(folder);
    ix.add('deal', 'x', countWords('Turbine supply agreement.'));
    expect(ix.has('deal', 'x')).toBe(true);
  });
  it('does not read a words3 index (most-used words, #1147) or a words4 one (words kept marks)', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'words3-deal.jsonl'), '{"d":"x","n":1,"t":"","w":"turbine:1"}\n');
    fs.writeFileSync(path.join(d, 'words4-deal.jsonl'), '{"d":"y","n":1,"t":"","w":"turbine:1"}\n');
    const ix = wordIndex(nodeFolder(d));
    expect([ix.has('deal', 'x'), ix.has('deal', 'y')]).toEqual([false, false]);
  });
  it('scores anything given as name, title and body words by the same BM25 the index uses', () => {
    const corpus = { size: 10, avgLength: 20, docsWith: (w: string) => (w === 'lockup' ? 1 : 9) };
    const idf = (n: number) => Math.log(1 + (10 - n + 0.5) / (n + 0.5));
    const none = (_w: string) => 0;
    const got = bm25(new Set(['lockup']), [
      { id: 'named', named: new Set(['lockup']), title: new Set(), tf: none, length: 20 },
      { id: 'titled', named: new Set(), title: new Set(['lockup']), tf: none, length: 20 },
      { id: 'body', named: new Set(), title: new Set(), tf: (w) => (w === 'lockup' ? 1 : 0), length: 20 },
      { id: 'none', named: new Set(), title: new Set(), tf: none, length: 20 },
    ], corpus);
    expect(got.get('named')).toBeCloseTo(WEIGHT.name * idf(1), 10);
    expect(got.get('titled')).toBeCloseTo(WEIGHT.title * idf(1), 10);
    // one use in a document of average length: a term weight of 1
    expect(got.get('body')).toBeCloseTo(idf(1), 10);
    expect(got.get('none')).toBe(0);
    expect(bm25(new Set(['other']), [{ id: 'b', named: new Set(['other']), title: new Set(), tf: none, length: 20 }],
      corpus).get('b')).toBeCloseTo(WEIGHT.name * idf(9), 10);
  });
  it('holds a long document’s length against it only by the penalty asked for', () => {
    const corpus = { size: 10, avgLength: 20, docsWith: () => 1 };
    const use = (id: string, length: number) =>
      ({ id, named: new Set<string>(), title: new Set<string>(), tf: () => 1, length });
    const entries = [use('short', 20), use('long', 200)];
    const usual = bm25(new Set(['lockup']), entries, corpus);
    expect(usual.get('long')).toBeLessThan(usual.get('short')!);
    const none = bm25(new Set(['lockup']), entries, corpus, 0);
    expect(none.get('long')).toBeCloseTo(none.get('short')!, 10);
  });

  describe('ranks a document by its pages, with no length penalty', () => {
    const filler = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => `${tag}${'abcdefghij'[i % 10]}x`).join(' ');
    const intro = filler(60, 'intro');
    const clause = `${filler(80, 'clause')} zorp quix`;
    const pages = (n: number) => Array.from({ length: n }, (_, i) => filler(80, `p${'abcdefghij'[i % 10]}`));
    const score = (docs: Record<string, string[]>, ask: string) => {
      const ix = wordIndex(nodeFolder(dir()));
      for (const [id, texts] of Object.entries(docs)) ix.add('d', id, countPages(texts));
      return ix.score('d', q(ask), Object.keys(docs).map((id) => named(id, `${id} Agreement.pdf`)));
    };
    it('counts each page on its own and takes the title from page one', () => {
      const w = countPages([`Permit schedule. ${'Air emissions. '.repeat(2)}`, 'Permit 12.']);
      expect(w.map((p) => Object.fromEntries(p.counts)))
        .toEqual([{ permit: 1, schedule: 1, air: 2, emission: 2 }, { permit: 1, '12': 1 }]);
      expect(w[0].title).toEqual(['permit', 'schedule', 'air', 'emission']);
      expect(w.map((p) => p.length)).toEqual([6, 2]);
    });
    it('scores a clause on one page of a long agreement as the same page in a short document', () => {
      const docs = { long: [intro, ...pages(200), clause], short: [intro, clause], none: [intro, ...pages(5)] };
      const s = score(docs, 'zorp quix');
      expect(s.get('long')).toBeCloseTo(s.get('short')!, 10);
      expect(s.get('short')!).toBeGreaterThan(0);
      expect(s.get('none')).toBe(0);
    });
    it(`adds up a document's ${PAGES_COUNTED} best pages and no more`, () => {
      const one = [intro, clause, ...pages(3)];
      const two = [intro, clause, clause, ...pages(3)];
      const many = [intro, clause, clause, clause, clause, ...pages(3)];
      const s = score({ one, two, many }, 'zorp quix');
      expect(s.get('two')!).toBeGreaterThan(s.get('one')! * 1.9);
      expect(s.get('many')).toBeCloseTo(s.get('two')!, 10);
    });
    it('keeps no page of a document read again, and scores a document with no pages', () => {
      const ix = wordIndex(nodeFolder(dir()));
      ix.add('d', 'x', countPages([intro, clause]));
      ix.add('d', 'x', countPages([intro]));
      ix.add('d', 'empty', []);
      const s = ix.score('d', q('zorp'), [named('x', 'x.pdf'), named('empty', 'empty.pdf')]);
      expect([s.get('x'), s.get('empty')]).toEqual([0, 0]);
      expect(ix.has('d', 'empty')).toBe(true);
    });
  });
});
