// @vitest-environment node
// No rule reads words in a file or folder name to decide what a document is: names are compared as written.
import { describe, it, expect } from 'vitest';
import { cleanDrafts, againstOf, type BlacklineDoc } from '../../src/backend/blacklines';
import { coreSet, type CoreDoc, type CoreItem } from '../../src/backend/core';
import { families } from '../../src/backend/families';
import { docFamilies } from '../../src/backend/related';
import { control } from '../../src/control';

const L = control.lists;
const filler = new Set([...L.searchFiller, ...L.indexFiller].map((w) => w.toLowerCase()));
const read = (paths: string[]) =>
  docFamilies({
    docs: paths.map((p) => ({ docId: p, path: p })),
    library: L.synonyms as string[][],
    filler,
    relation: L.relationWords,
    instrument: L.instrumentWords,
    series: L.seriesWords,
    part: L.partWords,
  } as never);
const core = (docs: CoreDoc[], items: CoreItem[]) => coreSet({
  docs, items, library: [['PPA', 'power purchase agreement']], filler: new Set(['the', 'of', 'pdf']), ask: new Set(),
});
const doc = (docId: string, rel: string): BlacklineDoc => ({
  docId,
  name: rel.split('/').pop()!,
  folder: '/n/Room',
  rel,
});
const dated = (folder: string, date: string, id: string) => ({ docId: id, path: `${folder}/${date}/PPA.docx` });

describe('no rule reads words in a file or folder name', () => {
  it('a folder called Precedents is an ordinary folder: its dated drafts form a family', () => {
    const fams = families([dated('Precedents', '2026-03-01', 'a'), dated('Precedents', '2026-04-15', 'b')]);
    expect(fams.map((f) => f.drafts.map((d) => d.docId))).toEqual([['b', 'a']]);
  });
  it('a document in a Precedents folder is a clean draft and no blackline is told apart by it', () => {
    const docs = [doc('p', 'Precedents/PPA.docx'), doc('r', 'Precedents/PPA redline.pdf')];
    const pairs = cleanDrafts(docs);
    expect(Object.fromEntries(pairs)).toEqual({ r: 'p' });
    expect(Object.fromEntries(againstOf(docs, pairs))).toEqual({ r: 'unknown' });
  });
  it('a file named Tracker or Index is an ordinary document, not a hub', () => {
    const s = core([{ docId: 'a', path: 'Room/PPA Tracker.xlsx' }, { docId: 'b', path: 'Room/Document Index.pdf' }],
      [{ id: 'i', text: 'PPA tracker' }, { id: 'j', text: 'Document index' }]);
    expect(s.hubs).toEqual([]);
  });
  it('a blackline is compared with its original by name as written, "signed" included', () => {
    const docs = [doc('r', 'Legal/SPA Redline to SPA signed.pdf'), doc('c', 'Legal/SPA.docx')];
    const pairs = cleanDrafts(docs);
    expect(Object.fromEntries(againstOf(docs, pairs))).toEqual({ r: 'unknown' });
  });
  it('"Co" in a name is not rewritten to "Company": it is compared as written', () => {
    const f = read([
      'Corporate/Relecloud Operating Agreement.pdf', 'Corporate/Relecloud Co 2 - Officer Certificate.pdf',
    ]);
    expect(f.of.has('Corporate/Relecloud Co 2 - Officer Certificate.pdf')).toBe(true);
  });
  it('search and index filler list no file name word: not "document" and not a file extension', () => {
    const nameWords = ['document', 'documents', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'csv', 'ppt', 'pptx'];
    for (const list of [L.searchFiller, L.indexFiller]) {
      for (const word of nameWords) expect(list, word).not.toContain(word);
    }
  });
});
