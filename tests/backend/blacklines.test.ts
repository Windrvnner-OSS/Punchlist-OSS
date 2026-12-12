import { expect, it } from 'vitest';
import { cleanDrafts } from '../../src/backend/blacklines';
import { storedOutcome } from './comparisonFixture';

it('distinguishes a retained clean dependency, a standalone comparison and an unresolved candidate', () => {
  const outcome = storedOutcome([]);
  outcome.comparisons = [
    { candidate: 'paired', clean: 'gone', scope: 'full', original: null },
    { candidate: 'standalone', clean: null, scope: 'partial', original: null },
  ];
  outcome.unresolvedComparisons = ['unresolved'];
  expect(Object.fromEntries(cleanDrafts([], [outcome]))).toEqual({
    paired: 'gone', standalone: false, unresolved: null,
  });
});

it('uses the readable original rendition for context without changing the backed version', () => {
  const outcome = storedOutcome(['word', 'pdf', 'marked'].map((docId) => ({ docId })));
  outcome.gone = ['word'];
  outcome.families = [{
    versions: [
      { id: 'word', renditions: ['word', 'pdf'], completeness: 'complete' },
      { id: 'marked', renditions: ['marked'], completeness: 'complete', backing: { scope: 'full', original: 'word' } },
    ],
    latestVersionId: 'marked',
  }];
  expect(cleanDrafts(outcome.families, [outcome]).get('marked')).toEqual({
    kind: 'comparisonBackedLatest', versionId: 'marked', scope: 'full', originalDocId: 'pdf',
  });
});
