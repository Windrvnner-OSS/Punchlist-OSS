// @vitest-environment node
// The check agent's tree tools (src/backend/agentTree.ts): opening a folder shows only its direct contents, with the
// count of documents under each subfolder, a page at a time; documents carry their draft family from families.ts.
import { it, expect } from 'vitest';
import { countUnder, openFolder, withFamilies, type DocLine, type TreeDoc } from '../../src/backend/agentTree';
import { findPage } from '../../src/backend/agentBatches';
import { families } from '../../src/backend/families';

const deep = 'Room/a/b/c/d/e/f/g/h/i/j/k';
const doc = (n: number, path: string, summary?: string): TreeDoc => ({
  docId: `doc_${n}`, path, ...(summary ? { summary } : {}),
});
/** a 12-level tree with 1,000 files in one leaf, and a folder holding 1,000 subfolders of one file each */
const room = (): TreeDoc[] => [
  ...Array.from({ length: 1000 }, (_, i) => doc(i, `${deep}/leaf/file ${String(i).padStart(4, '0')}.pdf`)),
  ...Array.from({ length: 1000 }, (_, i) => doc(2000 + i, `Room/many/sub ${String(i).padStart(4, '0')}/one.pdf`)),
  doc(5000, 'Room/readme.txt', 'what the room holds'),
];
const lines = (docs: TreeDoc[]) => withFamilies(docs, []);
const view = (docs: DocLine[], path: string, page = 1, size = 25) => {
  const v = openFolder(docs, path, page, size, 100_000);
  if ('notFound' in v) throw new Error(`not a folder: ${path}`);
  return v;
};

it('counts the documents under every folder at any depth, in one pass', () => {
  const counts = countUnder(room().map((d) => d.path));
  expect(counts.get('Room')).toBe(2001);
  expect(counts.get(`${deep}/leaf`)).toBe(1000);
  expect(counts.get('Room/many')).toBe(1000);
});

it('shows a folder\'s direct contents only: a subfolder with its count, never the files under it', () => {
  const v = view(lines(room()), deep);
  expect(v.folders.items).toEqual([{ name: 'leaf', path: `${deep}/leaf`, docs: 1000 }]);
  expect(v.files.total).toBe(0);
});

it('pages 1,000 files and 1,000 subfolders, A to Z', () => {
  const files = view(lines(room()), `${deep}/leaf`, 2);
  expect(files.files.pages).toBe(40);
  expect(files.files.items).toHaveLength(25);
  expect(files.files.items[0].path.endsWith('file 0025.pdf')).toBe(true);
  const subs = view(lines(room()), 'Room/many', 40);
  expect(subs.folders.total).toBe(1000);
  expect(subs.folders.items.at(-1)?.name).toBe('sub 0999');
});

it('lists a document with no summary, and shows the summary of one that has it', () => {
  const v = view(lines(room()), 'Room');
  const readme = v.files.items.find((f) => f.path === 'Room/readme.txt');
  expect(readme?.summary).toBe('what the room holds');
  const bare = view(lines([doc(1, 'Room/x/bare.pdf')]), 'Room/x').files.items[0];
  expect(bare.summary).toBeUndefined();
});

it('an unknown path gives the data room\'s top-level listing, never a guess', () => {
  const v = openFolder(lines(room()), 'Room/nope', 1, 25, 100_000);
  expect('notFound' in v && v.notFound).toBe('Room/nope');
  expect('notFound' in v && v.root.folders.items.map((f) => f.name)).toEqual(['Room']);
});

it('opens only the exact path when two folders share a name under different parents', () => {
  const docs = lines([doc(1, 'Room/A/Permits/a.pdf'), doc(2, 'Room/B/Permits/b.pdf')]);
  expect(view(docs, 'Room/A/Permits').files.items.map((f) => f.docId)).toEqual(['doc_1']);
});

it('shows every draft of a family without inferring a current draft', () => {
  const drafts = ['01', '02', '03'].map((month, i) => doc(i + 1, `Room/2025-${month}-10/SPA.docx`));
  const offered = drafts.map((draft, index) => ({
    ...draft, relations: { same: drafts.slice(index + 1).map(({ docId }) => docId), reason: 'Revision' },
  }));
  const out = withFamilies(drafts, families(offered));
  expect(out.map((d) => d.family?.drafts)).toEqual([3, 3, 3]);
  expect(out.every((line) => line.family?.chosen === false)).toBe(true);
  expect(out[0].family?.details.drafts.map(({ path }) => path)).toEqual(drafts.map(({ path }) => path));
});

it('leaves documents that families.ts does not group without a family note', () => {
  const out = withFamilies([doc(1, 'Room/a/SPA.docx'), doc(2, 'Room/b/SPA.docx')], []);
  expect(out.every((d) => d.family === undefined)).toBe(true);
});

it('pages a ranking as the chat\'s document search does, a blackline kept with its clean draft', () => {
  type Rec = import('../../src/backend/documents').DocRecord;
  const rec = (n: number) => ({ docId: `doc_${n}`, name: `d${n}.pdf` }) as unknown as Rec;
  const ranked = Array.from({ length: 20 }, (_, i) => ({ dealId: 'd1', rec: rec(i) }));
  const clean = new Map([['doc_3', rec(99)]]);
  const first = findPage(ranked, 1, 8, () => clean);
  expect(first.total).toBe(20);
  expect(first.items).toHaveLength(8);
  // a pair that would overflow a page starts the next one, so the blackline is never cut off its clean draft
  const narrow = (page: number) => findPage(ranked, page, 4, () => clean).items.map((d) => d.rec.docId);
  expect(narrow(1)).toEqual(['doc_0', 'doc_1', 'doc_2']);
  expect(narrow(2).slice(0, 2)).toEqual(['doc_99', 'doc_3']);
  expect(findPage(ranked, 9, 8).items).toEqual([]);
});
