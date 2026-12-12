// @vitest-environment node
// No rule reads words in a file or folder name to decide what a document is: names are compared as written.
import { revisions } from './comparisonFixture';
import { fieldReads } from '../adapters/fieldReads';
import { describe, it, expect } from 'vitest';
import { againstOf, cleanDrafts, type BlacklineDoc } from '../../src/backend/blacklines';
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
    const fams = families([first, second], [], [revisions('a', 'b')]);
    expect(fams.map((f) => f.drafts.map((d) => d.docId).sort())).toEqual([['a', 'b']]);
  });
  it('does not classify comparison wording in any folder', () => {
    const docs = [doc('p', 'Precedents/PPA.docx'), doc('r', 'Precedents/PPA redline.pdf')];
    expect(againstOf(docs, cleanDrafts()).size).toBe(0);
  });
  it('search and index filler list no file name word: not "document" and not a file extension', () => {
    const nameWords = ['document', 'documents', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'csv', 'ppt', 'pptx'];
    for (const list of [L.searchFiller, L.indexFiller]) {
      for (const word of nameWords) expect(list, word).not.toContain(word);
    }
  });
  it('checks 2,000 documents without classifying comparison words in names', () => {
    const kinds = ['PPA', 'EPC Contract', 'Credit Agreement', 'LTSA', 'Security Agreement'];
    const docs: BlacklineDoc[] = [];
    for (let i = 0; i < 1850; i++) docs.push(doc(`d${i}`, `Precedents/${kinds[i % 5]} Notice ${i}.docx`));
    for (let i = 0; i < 150; i++) {
      docs.push(doc(`b${i}`, `Precedents/${kinds[i % 5]} Notice ${i} Redline to ${kinds[i % 5]} Notice ${i}.pdf`));
    }
    const namesRead = fieldReads(docs, 'name');
    const pairs = cleanDrafts();
    const against = againstOf(docs, pairs);
    expect(namesRead()).toBe(0);
    expect(pairs.size).toBe(0);
    expect(against.size).toBe(0);
  });
});
