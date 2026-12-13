// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  candidateShares, candidateTokens, issueCandidates, issuesListSortPrompt,
} from '../../src/backend/issuesListSortPrompt';

const findings = Array.from({ length: 6 }, (_, k) => ({
  id: `f${k}`, title: `Finding ${k}`, text: `Words of finding ${k}.`,
}));
const points = Array.from({ length: 8 }, (_, k) => ({ text: `Point ${k + 1} asks for the agreed position.` }));

describe('the candidates of an issues-list part', () => {
  it('are the findings, then the earlier points that are not the part\'s own, each whole', () => {
    const all = issueCandidates(findings, points, [4, 5]);
    expect(all.filter((c) => c.kind === 'finding').map((c) => c.kind === 'finding' && c.id)).toEqual(
      ['f0', 'f1', 'f2', 'f3', 'f4', 'f5'],
    );
    expect(all.filter((c) => c.kind === 'point').map((c) => c.kind === 'point' && c.k)).toEqual([0, 1, 2, 3]);
    expect(all.find((c) => c.kind === 'finding')!.text).toBe('Finding 0: Words of finding 0.');
  });
  it('split into shares that lose nothing, keep their order and fit the room, a share of one excepted', () => {
    const all = issueCandidates(findings, points, [7]);
    const room = candidateTokens(all[0]) * 3.5;
    const shares = candidateShares(all, room);
    expect(shares.flat()).toEqual(all);
    expect(shares.length).toBeGreaterThan(1);
    for (const share of shares) {
      expect(share.reduce((n, c) => n + candidateTokens(c), 0)).toBeLessThanOrEqual(room);
    }
    expect(candidateShares(all, 0).every((share) => share.length === 1)).toBe(true);
  });
  it('make one empty share when there is nothing to compare with', () => {
    expect(candidateShares([], 100)).toEqual([[]]);
    expect(issueCandidates([], points, [0])).toEqual([]);
  });
});

describe('the issues-list sort prompt', () => {
  it('shows the own points and the share in full and asks only about the points named', () => {
    const share = issueCandidates(findings, points, [4, 5]).slice(5, 8);
    const prompt = issuesListSortPrompt({ points, workstreams: ['Legal'] }, [4, 5], share, [5]);
    expect(prompt).toContain('BEGIN DOCUMENT TEXT f5\nFinding 5: Words of finding 5.\nEND DOCUMENT TEXT f5');
    expect(prompt).toContain('P1: Point 1 asks for the agreed position.');
    expect(prompt).toContain('P5: Point 5 asks for the agreed position.');
    expect(prompt).not.toContain('P3: ');
    expect(prompt).toContain('For each of points P6:');
    expect(prompt).not.toMatch(/opening words|by their titles|…/);
  });
});
