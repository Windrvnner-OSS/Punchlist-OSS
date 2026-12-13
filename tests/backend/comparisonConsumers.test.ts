import { expect, it } from 'vitest';
import { splitBatch } from '../../src/backend/agentBatches';
import { treeKit } from '../../src/backend/agentTreeKit';
import type { ComparisonPair, ComparisonPairs } from '../../src/backend/blacklines';
import type { DocRecord } from '../../src/backend/documents';
import { modelDocumentListing } from '../../src/backend/modelDocumentListing';
import { reassessmentBatches } from '../../src/backend/reassessReads';
import { cleanRecordsMemo } from '../../src/backend/searchMemo';

const record = (docId: string): DocRecord => ({
  docId, name: docId + '.pdf', rel: docId + '.pdf', folder: 'Room', hash: docId, size: 1, pages: 4,
});
const records = ['source', 'clean', 'paired', 'unresolved', 'standalone', 'original', 'full', 'partial'].map(record);
const pairs: ComparisonPairs = new Map<string, ComparisonPair>([
  ['paired', 'clean'],
  ['unresolved', null],
  ['standalone', false],
  ['full', { kind: 'comparisonBackedLatest', versionId: 'full', scope: 'full', originalDocId: 'original' }],
  ['partial', { kind: 'comparisonBackedLatest', versionId: 'full', scope: 'partial', originalDocId: 'original' }],
]);
const docIds = (docs: readonly { rec: DocRecord }[]) => docs.map(({ rec }) => rec.docId);

it('omits unresolved comparisons and shut dependencies from tree picks', () => {
  const open = (shut: [string, string][]) => treeKit({
    dealId: 'deal', records, shut: new Map(shut), clean: pairs,
    where: (doc) => doc.rel, rank: (hidden) => records.filter(({ docId }) => !hidden.has(docId)),
  });
  expect(docIds(open([]).records)).toEqual(['source', 'clean', 'paired', 'standalone', 'original', 'full', 'partial']);
  const shut: [string, string][] = [['clean', 'Closed'], ['original', 'Closed'], ['partial', 'Closed']];
  const visible = open(shut);
  expect(docIds(visible.records)).toEqual(['source', 'standalone', 'full']);
  expect(docIds(visible.find('comparison'))).toEqual(docIds(visible.records));
});

it('keeps the real clean dependency through a retry split without grouping backing with the original', () => {
  const requested = records.filter(({ docId }) => ['paired', 'full', 'original'].includes(docId));
  const clean = cleanRecordsMemo(pairs)(records);
  const [batch] = reassessmentBatches(requested.map((rec) => ({ dealId: 'deal', rec })), clean, 10);
  expect(batch.units.map(({ recs }) => docIds(recs))).toEqual([['clean', 'paired'], ['original'], ['full']]);
  expect(splitBatch(batch).map(({ recs }) => docIds(recs))).toEqual([['clean', 'paired', 'original'], ['full']]);
});

it.each([false, true])('supplies permitted original context before backing, original shut %s', async (closed) => {
  const send = modelDocumentListing({
    missing: () => {}, describe: () => {}, records: () => records,
    shut: () => new Map(closed ? [['original', 'Closed']] : []),
    load: async (_deal, docs) => Object.fromEntries(docs.map(({ docId }) => [docId, 'file-' + docId])),
    path: () => (rec) => rec.rel,
    kinds: () => ({ pairs, against: new Map([['full', 'own']]) }),
    annotations: async () => [], pipeline: 'A',
  });
  const picks = ['source', 'clean', 'paired', 'standalone', 'unresolved', 'full', 'partial'].map(record);
  const got = await send(picks.map((rec) => ({ dealId: 'deal', rec })), false,
    { halvings: 0, listed: 0 }, ({ rec }) => ({ path: rec.rel }), 'standard', true);
  expect(docIds(got.got)).toEqual([
    ...(closed ? [] : ['original']), 'source', 'clean', 'paired', 'standalone', 'full', 'partial',
  ]);
  expect(got.listing).toContain('full comparison, no clean later draft');
  expect(got.listing).toContain('partial comparison, no clean later draft');
  expect(got.listing.includes('Original context: original')).toBe(!closed);
  const dependencies = got.preparation.sources.flatMap(({ rec, requires }) => requires
    ? [[rec.docId, requires.docId]] : []);
  expect(dependencies).toEqual([['paired', 'clean']]);
});
