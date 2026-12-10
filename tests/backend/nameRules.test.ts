// @vitest-environment node
// No rule reads words in a file or folder name to decide what a document is: names are compared as written.
import { describe, it, expect } from 'vitest';
import { cleanDrafts, type BlacklineDoc } from '../../src/backend/blacklines';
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
  it('does not classify comparison wording in any folder', () => {
    const docs = [doc('p', 'Precedents/PPA.docx'), doc('r', 'Precedents/PPA redline.pdf')];
    expect(cleanDrafts(docs).size).toBe(0);
  });
  it('search and index filler list no file name word: not "document" and not a file extension', () => {
    const nameWords = ['document', 'documents', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'csv', 'ppt', 'pptx'];
    for (const list of [L.searchFiller, L.indexFiller]) {
      for (const word of nameWords) expect(list, word).not.toContain(word);
    }
  });
});
