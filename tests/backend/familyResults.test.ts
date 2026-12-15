import { expect, it } from 'vitest';
import type { FamilyOutcome } from '../../src/backend/familyJournal';
import { evidenceOf } from '../../src/backend/familyEvidence';
import { newestAmong, orderReduction } from '../../src/backend/familyOrder';
import { familyFingerprint, projectOutcomes } from '../../src/backend/familyResults';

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

const stamped = (docId: string, times: Record<string, { modified?: number; created?: number }>) =>
  evidenceOf({ docId, name: 'Agreement.pdf', hash: docId, folder: 'room', rel: 'Agreement.pdf', size: 1, times },
    { closed: new Set(), sight: new Map() }, { order: 'mdy', lastCompactYear: null })!;

it('changes the family fingerprint when file times change which draft is older, and only then', () => {
  const day = 86_400_000;
  const fingerprint = (a: number, b: number, home?: [number, number]) => familyFingerprint({
    evidence: [
      stamped('a', { office: { modified: a }, ...home ? { home: { modified: home[0] } } : {} }),
      stamped('b', { office: { modified: b }, ...home ? { home: { modified: home[1] } } : {} }),
    ],
  }, []);
  const settled = fingerprint(10 * day, 20 * day);
  expect(fingerprint(30 * day, 40 * day)).toBe(settled);
  expect(fingerprint(20 * day, 10 * day)).not.toBe(settled);
  // Another PC's times for both drafts can order them, so they count; one draft's time alone orders nothing.
  expect(fingerprint(10 * day, 20 * day, [5 * day, 6 * day])).not.toBe(settled);
  const oneSighting = familyFingerprint({ evidence: [stamped('a', { office: { modified: 10 * day } }),
    stamped('b', { office: { modified: 20 * day }, home: { modified: day } })] }, []);
  expect(oneSighting).toBe(settled);
});

const threeDrafts = {
  ...revisions[0], latestVersionId: 'c',
  versions: [...revisions[0].versions, { id: 'c', renditions: ['c'], completeness: 'complete' as const }],
};

it.each([
  { reversed: false, extra: 'x' },
  { reversed: true, extra: 'x' },
  { reversed: false, extra: 'y' },
  { reversed: true, extra: 'y' },
])('omits conflicting saved orders with reversed=$reversed and extra input $extra', ({ reversed, extra }) => {
  const first = {
    ...outcome(['a', 'b', 'c', extra]),
    families: [{ ...threeDrafts, order: [['a', 'b'], ['b', 'c']] as const }],
  };
  const second = {
    ...outcome(['a', 'b', 'c', 'y', 'z']),
    families: [{ ...threeDrafts, order: [['b', 'a'], ['a', 'c']] as const }],
  };
  const projected = projectOutcomes(reversed ? [second, first] : [first, second]);
  expect(projected.flatMap(({ families }) => families)).toEqual([]);
});

it('keeps one family when saved orders list the same edges in different sequences', () => {
  const first = {
    ...outcome(['a', 'b', 'c', 'x']),
    families: [{ ...threeDrafts, order: [['a', 'b'], ['b', 'c']] as const }],
  };
  const second = {
    ...outcome(['a', 'b', 'c', 'y']),
    families: [{ ...threeDrafts, order: [['b', 'c'], ['a', 'b']] as const }],
  };
  expect(projectOutcomes([first, second]).flatMap(({ families }) => families)).toEqual(first.families);
});

it.each([false, true])('keeps one family with a redundant order edge (reversed=%s)', (reversed) => {
  const first = {
    ...outcome(['a', 'b', 'c', 'x']),
    families: [{ ...threeDrafts, order: [['a', 'b'], ['b', 'c']] as const }],
  };
  const second = {
    ...outcome(['a', 'b', 'c', 'y']),
    families: [{ ...threeDrafts, order: [['a', 'b'], ['b', 'c'], ['a', 'c']] as const }],
  };
  const projected = projectOutcomes(reversed ? [second, first] : [first, second]);
  expect(projected.flatMap(({ families }) => families.map(({ versions }) => versions))).toEqual([threeDrafts.versions]);
});

const chainIds = Array.from({ length: 2000 }, (_, index) => String(index).padStart(4, '0'));
const chainOrder = chainIds.slice(1).map((newer, index) => [chainIds[index], newer] as const);

it('reduces a 2,000-version all-pairs order to 1,999 sorted edges in under three seconds', () => {
  const allPairs = pairsOf(chainIds).reverse();
  const started = performance.now();
  const reduced = orderReduction(allPairs);
  expect(performance.now() - started).toBeLessThan(3000);
  expect(reduced).toEqual(chainOrder);
});

it('keeps one shared 2,000-version family in under one second', () => {
  const family = {
    versions: chainIds.map((id) => ({ id, renditions: [id], completeness: 'complete' as const })),
    latestVersionId: chainIds.at(-1),
    order: chainOrder,
  };
  const outcomes = ['extra-a', 'extra-b'].map((extra): FamilyOutcome => ({
    ...outcome([]), input: [...chainIds, extra], fingerprint: extra, families: [family],
  }));
  const started = performance.now();
  const projected = projectOutcomes(outcomes);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(projected.flatMap(({ families }) => families)).toEqual([family]);
});

it('removes only the redundant edge from a fork that rejoins', () => {
  expect(orderReduction([['A', 'D'], ['C', 'D'], ['A', 'C'], ['B', 'D'], ['A', 'B']]))
    .toEqual([['A', 'B'], ['A', 'C'], ['B', 'D'], ['C', 'D']]);
});

it('finds the newest live version through a missing intermediate version', () => {
  expect(newestAmong(['a', 'c'], [['a', 'b'], ['b', 'c']])).toBe('c');
});
