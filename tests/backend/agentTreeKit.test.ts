// @vitest-environment node
// The deal's documents as the check agent's tree tools see them (src/backend/agentTreeKit.ts): a document in a folder
// this person may not open is never listed or found, a blackline whose clean draft is shut goes with it, and the closed
// folders a search matched are named without listing what is in them.
import { revisions } from './comparisonFixture';
import { it, expect } from 'vitest';
import { ATTACHED, shownPath } from '../../src/backend/roomPath';
import { treeKit } from '../../src/backend/agentTreeKit';
import type { DocRecord } from '../../src/backend/documents';

const rec = (n: number, rel: string, summary?: string) =>
  ({ docId: `doc_${n}`, folder: '/data/Room', rel, ...(summary ? { summary } : {}) }) as unknown as DocRecord;
const where = (r: DocRecord) => `Room/${(r as unknown as { rel: string }).rel}`;
const records = [
  rec(1, 'Permits/air permit.pdf', 'the air permit'),
  rec(2, 'Board/minutes.pdf'),
  rec(3, 'Board/minutes blackline.pdf'),
  rec(4, 'Board/minutes clean.pdf'),
];
/** a search that finds a record whose path or summary has the query, minus `not` */
const rank = (not: Set<string>, query: string) =>
  records.filter((r) => !not.has(r.docId) && `${where(r)} ${r.summary ?? ''}`.includes(query));
const kit = (shut: Record<string, string>, clean: [string, string | false][] = []) =>
  treeKit({ dealId: 'd1', records, shut: new Map(Object.entries(shut)), clean: new Map(clean), where, rank });

it('lists every document with its summary when nothing is closed', () => {
  const docs = kit({}).docs;
  expect(docs.map((d) => d.path)).toContain('Room/Permits/air permit.pdf');
  expect(docs.find((d) => d.docId === 'doc_1')?.summary).toBe('the air permit');
});

it('never lists or finds a document in a closed folder, nor a blackline whose clean draft is in one', () => {
  const k = kit({ doc_4: 'Room/Board' }, [['doc_3', 'doc_4']]);
  expect(k.docs.map((d) => d.docId)).toEqual(['doc_1', 'doc_2']);
  expect(k.find('minutes').map((d) => d.rec.docId)).toEqual(['doc_2']);
});

it('names the closed folders a search matched, without listing what is in them', () => {
  const k = kit({ doc_4: 'Room/Board' });
  expect(k.closed('clean')).toEqual(['Room/Board']);
  expect(k.closed('air permit')).toEqual([]);
});

it('finds with the deal\'s own ranking, each hit with its deal', () => {
  const found = kit({}).find('permit');
  expect(found).toEqual([{ dealId: 'd1', rec: records[0] }]);
});

it('groups related attachments across install directories and preserves the displayed paths', () => {
  const drafts = [
    { ...rec(1, 'd1/office/file1.docx'), folder: ATTACHED, name: 'SPA v1.docx' },
    { ...rec(2, 'd1/laptop/file2.docx'), folder: ATTACHED, name: 'SPA v2.docx' },
    { ...rec(3, 'd1/office/file3.docx'), folder: ATTACHED, name: 'SPA v3.docx' },
  ];
  const records: DocRecord[] = drafts;
  const tree = treeKit({
    decisions: [revisions(records[0].docId, records[1].docId)],
    dealId: 'd1', records, shut: new Map(), clean: new Map(), rank: () => [],
    where: (record) => shownPath(record, 'Attachments'),
  });
  expect(tree.docs[0].family).toMatchObject({ drafts: 2, chosen: false });
  expect(tree.docs[1].path).toBe('Attachments/SPA v2.docx');
  expect(tree.docs[2].family).toBeUndefined();
});
