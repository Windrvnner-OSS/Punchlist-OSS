import { expect, it } from 'vitest';
import type { FamilyOutcome } from '../../src/backend/familyJournal';
import { projectOutcomes } from '../../src/backend/familyResults';

const pairsOf = (ids: string[]) => ids.flatMap((left, index) =>
  ids.slice(index + 1).map((right): [string, string] => [left, right]));
const revisions = [{
  versions: [{ id: 'a', renditions: ['a'], completeness: 'complete' as const },
    { id: 'b', renditions: ['b'], completeness: 'complete' as const }],
  latestVersionId: 'b', lastCompleteVersionId: 'b',
}];
const attached = (candidate: string) => ({ candidate, scope: 'full' as const, original: 'a', clean: 'b' });

function outcome(input: string[], comparisons: ReturnType<typeof attached>[] = []): FamilyOutcome {
  return {
    kind: 'family', input, fingerprint: input.join(), families: revisions, comparisons,
    checkedPairs: pairsOf(input), checkedMeaning: [], comparisonCandidates: [], gone: [], scores: [],
  } as unknown as FamilyOutcome;
}

it('keeps one family when two PCs verified the same clean drafts with different comparisons', () => {
  const projected = projectOutcomes([
    outcome(['a', 'b', 'c1'], [attached('c1')]), outcome(['a', 'b', 'c2'], [attached('c2')]),
  ]);
  expect(projected.flatMap(({ families }) => families)).toEqual(revisions);
  expect(projected.flatMap(({ comparisons }) => comparisons.map(({ candidate }) => candidate)).sort())
    .toEqual(['c1', 'c2']);
});

it('keeps a narrower outcome whose verified comparison the wider outcome does not retain', () => {
  const projected = projectOutcomes([outcome(['a', 'b', 'c'], [attached('c')]), outcome(['a', 'b', 'c', 'd'])]);
  expect(projected.flatMap(({ comparisons }) => comparisons.map(({ candidate }) => candidate))).toEqual(['c']);
  expect(projected.flatMap(({ families }) => families)).toEqual(revisions);
});
