// @vitest-environment node
// No rule reads words in a file or folder name to decide what a document is: names are compared as written.
import { describe, it, expect } from 'vitest';
import { cleanDrafts, againstOf, type BlacklineDoc } from '../../src/backend/blacklines';
import { families } from '../../src/backend/families';
import { control } from '../../src/control';

const L = control.lists;
const doc = (docId: string, rel: string): BlacklineDoc => ({
  docId,
  name: rel.split('/').pop()!,
  folder: '/n/Room',
  rel,
});
const dated = (folder: string, date: string, id: string) => ({ docId: id, path: `${folder}/${date}/PPA.docx` });

describe('no rule reads words in a file or folder name', () => {
  it('groups related drafts regardless of the folder name', () => {
    const first = dated('Precedents', '2026-03-01', 'a');
    const second = dated('Precedents', '2026-04-15', 'b');
    const fams = families([{ ...first, relations: { same: ['b'], reason: 'Revision' } }, second]);
    expect(fams.map((f) => f.drafts.map((d) => d.docId).sort())).toEqual([['a', 'b']]);
  });
  it('a document in a Precedents folder is a clean draft and no blackline is told apart by it', () => {
    const docs = [doc('p', 'Precedents/PPA.docx'), doc('r', 'Precedents/PPA redline.pdf')];
    const pairs = cleanDrafts(docs);
    expect(Object.fromEntries(pairs)).toEqual({ r: 'p' });
    expect(Object.fromEntries(againstOf(docs, pairs))).toEqual({ r: 'unknown' });
  });
  it('a blackline is compared with its original by name as written, "signed" included', () => {
    const docs = [doc('r', 'Legal/SPA Redline to SPA signed.pdf'), doc('c', 'Legal/SPA.docx')];
    const pairs = cleanDrafts(docs);
    expect(Object.fromEntries(againstOf(docs, pairs))).toEqual({ r: 'unknown' });
  });
  it('search and index filler list no file name word: not "document" and not a file extension', () => {
    const nameWords = ['document', 'documents', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'csv', 'ppt', 'pptx'];
    for (const list of [L.searchFiller, L.indexFiller]) {
      for (const word of nameWords) expect(list, word).not.toContain(word);
    }
  });
  it('at deal scale, 2,000 documents with 150 blacklines in a Precedents folder are all ordinary', () => {
    const kinds = ['PPA', 'EPC Contract', 'Credit Agreement', 'LTSA', 'Security Agreement'];
    const docs: BlacklineDoc[] = [];
    for (let i = 0; i < 1850; i++) docs.push(doc(`d${i}`, `Precedents/${kinds[i % 5]} Notice ${i}.docx`));
    for (let i = 0; i < 150; i++) {
      docs.push(doc(`b${i}`, `Precedents/${kinds[i % 5]} Notice ${i} Redline to ${kinds[i % 5]} Notice ${i}.pdf`));
    }
    const started = Date.now();
    const pairs = cleanDrafts(docs);
    const against = againstOf(docs, pairs);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(pairs.size).toBe(150);
    expect([...against.values()].every((a) => a === 'own')).toBe(true);
  });
});
