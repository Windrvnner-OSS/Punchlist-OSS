// @vitest-environment node
/** Cutting a duplicate check's comparison after the service refuses it as too long (#452). */
import { describe, it, expect } from 'vitest';
import { halveForCutOff, LostItems, Refusals, samePrompt, splitCompare } from '../../src/backend/sameSplit';
import type { Compare } from '../../src/backend/sameSplit';

const range = (from: number, to: number) => Array.from({ length: to - from }, (_v, k) => from + k);
const shown = (part: Compare) => part.mine.length + part.rest.length;

/** the pairs a call compares: an item brought in with a later one of them and the rest, or, crossing, the rest */
function pairsOf({ mine, rest, cross }: Compare): string[] {
  const pairs: string[] = [];
  for (const [at, a] of mine.entries()) {
    for (const b of cross ? rest : [...mine.slice(at + 1), ...rest]) pairs.push(`${a}:${b}`);
  }
  return pairs;
}

/** the calls a part comes to when it is cut until each shows at most `fits` items */
function leaves(part: Compare, fits: number): Compare[] {
  if (shown(part) <= fits) return [part];
  return splitCompare(part).flatMap((child) => leaves(child, fits));
}

describe('splitCompare (#452)', () => {
  it('compares every pair of the part once, in calls that each show no more than they fit', () => {
    const part = { mine: range(0, 60), rest: range(60, 140) };
    const cut = leaves(part, 12);
    expect(cut.every((leaf) => shown(leaf) <= 12)).toBe(true);
    const compared = new Map<string, number>();
    for (const pair of cut.flatMap(pairsOf)) compared.set(pair, (compared.get(pair) ?? 0) + 1);
    expect([...compared.keys()].sort()).toEqual(pairsOf(part).sort());
    expect(Math.max(...compared.values())).toBe(1);
  });

  it('cuts the longer side of a call that crosses', () => {
    const wide = splitCompare({ mine: range(0, 40), rest: range(40, 50), cross: true });
    expect(wide.map((part) => [part.mine.length, part.rest.length])).toEqual([[20, 10], [20, 10]]);
    const tall = splitCompare({ mine: range(0, 5), rest: range(5, 90), cross: true });
    expect(tall.map((part) => [part.mine.length, part.rest.length])).toEqual([[5, 43], [5, 42]]);
  });

  it('never shows more than the call it cuts', () => {
    const calls = [
      { mine: range(0, 40), rest: range(40, 50), cross: true },
      { mine: range(0, 5), rest: range(5, 90), cross: true },
      { mine: range(0, 30), rest: [] },
      { mine: range(0, 30), rest: range(30, 60) },
    ];
    for (const part of calls) {
      for (const child of splitCompare(part)) expect(shown(child)).toBeLessThanOrEqual(shown(part));
    }
  });

  it('has nothing to cut for one item crossing one other, and asks nothing of a lone item with none to compare', () => {
    expect(splitCompare({ mine: [3], rest: [9], cross: true })).toEqual([]);
    expect(splitCompare({ mine: [3, 4], rest: [] }).every((c) => c.mine.length > 1 || c.rest.length > 0)).toBe(true);
  });
});

describe('halveForCutOff (#452)', () => {
  it('halves what is asked about; the first half is shown the second, unless the call only crosses', () => {
    expect(halveForCutOff({ mine: [0, 1, 2, 3], rest: [9] })).toEqual([
      { mine: [0, 1], rest: [2, 3, 9] },
      { mine: [2, 3], rest: [9] },
    ]);
    expect(halveForCutOff({ mine: [0, 1, 2, 3], rest: [9], cross: true })).toEqual([
      { mine: [0, 1], rest: [9], cross: true },
      { mine: [2, 3], rest: [9], cross: true },
    ]);
  });
});

describe('samePrompt (#452)', () => {
  it('asks a crossing call only for pairs with an item outside the first ones, and no other call so', () => {
    const lines = ['a', 'b', 'c'];
    expect(samePrompt(2, lines, false)).not.toContain('outside that range');
    expect(samePrompt(2, lines, true)).toContain('Only a pair of one item from 1 to 2 and one from outside that range');
    const head = 'Items 1 to 2 are being brought in; the others are already listed.\n';
    expect(samePrompt(2, lines, false)).toMatch(
      /BEGIN DOCUMENT TEXT (\S+)\n1: a\n2: b\n3: c\nEND DOCUMENT TEXT \1/);
    expect(samePrompt(2, lines, false)).toContain(head.trim());
  });
});

describe('LostItems and Refusals (#452)', () => {
  it('counts an item once however often it is lost, lists the items in order, and names the likelier reason', () => {
    const lost = new LostItems();
    lost.lose([7, 3], 'failed');
    lost.lose([3], 'unreachable');
    expect([lost.size, lost.places(), lost.kind()]).toEqual([2, [3, 7], 'failed']);
    lost.lose([9, 11], 'unreachable');
    expect(lost.kind()).toBe('unreachable');
  });

  it('holds a call back only once one as heavy has been refused', () => {
    const refusals = new Refusals((places) => places.length);
    expect(refusals.tooHeavy(range(0, 1000))).toBe(false);
    refusals.learn(range(0, 40));
    refusals.learn(range(0, 60));
    const heavy = [39, 40, 90].map((size) => refusals.tooHeavy(range(0, size)));
    expect(heavy).toEqual([false, true, true]);
  });
});
