import { expect } from 'vitest';
import type { logOf, roundsOf } from './splitKit';

export function expectFirstPassLog(lines: ReturnType<typeof logOf>, sampleSize: number) {
  // Reports and descriptions have their own claims and run alongside the round (#1585).
  const claimKeys = (line: { claim?: unknown; release?: unknown }) =>
    ((line.claim ?? line.release) as { keys?: string[] } | undefined)?.keys;
  const isDescription = (line: { claim?: unknown; release?: unknown }) =>
    claimKeys(line)?.every((key) => key.startsWith('describe:'));
  const isReport = (line: { claim?: unknown; release?: unknown; report?: unknown }) =>
    !!line.report || claimKeys(line)?.every((key) => key.startsWith('reports:'));
  // Relation reads also claim their own work outside the check round (#434).
  const isRelation = (line: { claim?: unknown; release?: unknown }) =>
    claimKeys(line)?.every((key) => key.startsWith('relate:'));
  const kindOf = (l: object) => Object.keys(l).find((k) => !['v', 'at', 'n', 'pc'].includes(k));
  // A startup report sweep can queue descriptions before the check publishes its plan.
  const planIndex = lines.findIndex((line) => line.plan);
  expect(lines.some((line, index) => isDescription(line) && index > planIndex)).toBe(true);
  const roundLines = lines.filter((line) => !isReport(line) && !isDescription(line) && !isRelation(line));
  // a line for each item, and a later one for each item of the sample, which replaces its pass (#1553)
  expect(roundLines.filter((l) => kindOf(l) === 'item').length).toBe(25 + sampleSize);
  // a slow machine may renew its membership, or its opening while it prepares, on the way: renewals are by the
  // clock, so only the first of each is pinned (#131)
  const firstMember = roundLines.findIndex((x) => x.member);
  const renewal = (l: (typeof roundLines)[number], i: number) => (!!l.member && firstMember < i)
    || (!!l.opening && roundLines.findIndex((x) => x.opening?.id === l.opening!.id) < i);
  const kinds = roundLines.filter((l, i) => kindOf(l) !== 'item' && !renewal(l, i)).map(kindOf);
  // After the plan: a claim, a `looked` line and a release for each block of the agent's looks; a claim and
  // release for the flagged item; and a claim, `sample` lines and a release for the sample (#1553).
  // The last claim and release are for hearing responses, because the round raised a finding.
  const block = ['claim', 'looked', 'release'];
  expect(kinds).toEqual([
    'opening', 'plan', 'member', ...block, ...block, ...block, 'claim', 'release',
    'claim', ...Array(sampleSize).fill('sample'), 'release', 'done', 'full', 'claim', 'release',
  ]);
}

export function expectOpenRound(rounds: ReturnType<typeof roundsOf>) {
  // Both PCs can publish a plan before seeing each other's plans. The newer round ends for the older one,
  // which leaves one round to finish.
  const remaining = [...rounds.values()].filter((round) => round.end?.kind !== 'abandoned');
  expect(remaining).toHaveLength(1);
  expect(remaining[0].end).toBeNull();
  return remaining[0].def.id;
}

/** Only unreleased claims from the surviving round can be taken over after its office member lapses. */
export function activeOfficeClaims(lines: ReturnType<typeof logOf>, office: string, round: string) {
  const held = new Set<string>();
  const prefix = `${round}:`;
  for (const { claim, release } of lines) {
    if (claim?.pc === office) {
      for (const key of claim.keys) {
        if (key.startsWith(prefix)) held.add(key);
      }
    }
    if (release?.pc === office) {
      for (const key of release.keys) held.delete(key);
    }
  }
  return held;
}
