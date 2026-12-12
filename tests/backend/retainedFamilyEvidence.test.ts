import { expect, it } from 'vitest';
import { comparisonDrafts, selectComparisonEvidence } from '../../src/backend/comparisonEvidence';
import type { ComparisonPair } from '../../src/backend/blacklines';
import type { DocRecord } from '../../src/backend/documents';

const record = (docId: string): DocRecord => ({
  docId, hash: docId, name: docId + '.pdf', rel: docId + '.pdf', folder: 'room', size: 1,
});

function room(shut: string[] = []) {
  const docs = [record('comparison'), record('original'), record('clean')];
  return {
    all: () => new Map(docs.map((doc) => [doc.docId, doc])), records: () => docs,
    onDeal: () => () => true, goneRecords: () => [],
    closedFamilyDrafts: () => new Map(shut.map((id) => [id, 'closed'])),
  };
}

it.each(['full', 'partial'] as const)('retains a readable %s original without a clean dependency', (scope) => {
  const pairs = new Map<string, ComparisonPair>([['comparison', {
    kind: 'comparisonBackedLatest', versionId: 'comparison', scope, originalDocId: 'original',
  }]]);
  expect(comparisonDrafts(room(), 'deal', pairs).size).toBe(0);
  const open = selectComparisonEvidence(room(), 'deal', ['comparison'], [], pairs, 5);
  expect(open.records.map(({ docId }) => docId)).toEqual(['original', 'comparison']);
  expect([...open.required]).toEqual(['comparison']);
  const candidate = selectComparisonEvidence(room(), 'deal', [], ['comparison'], pairs, 5);
  expect(candidate.records.map(({ docId }) => docId)).toEqual(['original', 'comparison']);
  expect(open.describeMissing('original', 'Original.pdf')).toContain('original');
  const shut = selectComparisonEvidence(room(['original']), 'deal', ['comparison'], [], pairs, 5);
  expect(shut.records.map(({ docId }) => docId)).toEqual(['comparison']);
});

it.each([null, false] as const)('keeps %s comparison status independent of clean context', (pair) => {
  const pairs = new Map([['comparison', pair]]);
  expect(comparisonDrafts(room(), 'deal', pairs).size).toBe(0);
  expect(selectComparisonEvidence(room(), 'deal', ['comparison'], [], pairs, 5).records).toEqual([
    record('comparison'),
  ]);
});

it('retains string clean IDs and names an unavailable clean draft', () => {
  const drafts = comparisonDrafts(room(), 'deal', new Map([['comparison', 'clean']]));
  expect(drafts.get('comparison')).toEqual(record('clean'));
  const missing = selectComparisonEvidence(room(), 'deal', ['comparison'], [],
    new Map([['comparison', 'missing']]), 5);
  expect(missing.unresolved[0]?.name).toContain('clean draft missing');
});
