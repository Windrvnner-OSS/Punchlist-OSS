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
