import { describe, it, expect } from 'vitest';
import { longestFirst, shardOf, typicalTime } from '../../scripts/test-shard.mjs';
import fileTimes from '../unit-times.json' with { type: 'json' };

const ciTimes: Record<string, number> = fileTimes.files;
const suites = Object.keys(ciTimes).sort();
const sum = (names: string[]) => names.reduce((total, name) => total + ciTimes[name], 0);
const groupsOf = (names: string[], count: number, times: Record<string, number>) =>
  Array.from({ length: count }, (_, index) => shardOf(names, index + 1, count, times));

describe('splitting the suites into CI groups', () => {
  it('puts every suite in exactly one group, for any number of groups', () => {
    for (const count of [1, 2, 3, 4, 6, 8, suites.length, suites.length + 3]) {
      const placed = groupsOf(suites, count, ciTimes).flat();
      expect(placed.sort()).toEqual(suites);
    }
  });

  it('keeps the four CI groups within the longest suite of each other', () => {
    const totals = groupsOf(suites, 4, ciTimes).map(sum);
    const longest = Math.max(...Object.values(ciTimes));
    expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(longest);
    expect(Math.max(...totals)).toBeLessThanOrEqual(sum(suites) / 4 + (longest * 3) / 4);
  });

  it('splits only the named suites, and the same way on every call', () => {
    const named = ['checklist', 'questions', 'findings', 'recovery', 'files'];
    const times = { checklist: 410, recovery: 178, questions: 233, findings: 197, files: 30 };
    const groups = groupsOf(named, 2, times);
    expect(groups.flat().sort()).toEqual([...named].sort());
    expect(groupsOf(named, 2, times)).toEqual(groups);
    expect(groups).toEqual([['checklist', 'recovery'], ['questions', 'findings', 'files']]);
  });

  it('gives a suite with no CI time the middle time, so it still lands in a group', () => {
    const times = { long: 300, middle: 100, short: 10 };
    expect(typicalTime(times)).toBe(100);
    const groups = groupsOf(['long', 'middle', 'short', 'newcomer'], 2, times);
    expect(groups).toEqual([['long'], ['middle', 'newcomer', 'short']]);
    expect(typicalTime({})).toBe(1);
  });
});

describe('ordering a group', () => {
  it('starts the longest first, with ties in name order', () => {
    expect(longestFirst(['b', 'a', 'c', 'd'], { a: 5, b: 5, c: 50, d: 1 })).toEqual(['c', 'a', 'b', 'd']);
  });

  it('ignores times that are not positive numbers', () => {
    const times = { a: 10, b: Number.NaN, c: -4, d: 30, e: 20 } as Record<string, number>;
    expect(longestFirst(['a', 'b', 'c', 'd', 'e'], times)).toEqual(['d', 'b', 'c', 'e', 'a']);
  });
});
