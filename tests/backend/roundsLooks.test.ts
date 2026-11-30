// @vitest-environment node
// What a piece needs when its look and its result were written apart, or by two PCs (#1553).
import { describe, it, expect } from 'vitest';
import { view, factsOf, need, sampled, type RLine, type RoundDef, type Piece, type LookedItem } from '../../src/backend/rounds';

let n = 0;
const L = (o: Partial<RLine>, pc = 'a'): RLine => ({ at: '2026-11-12T09:00:00.000Z', n: ++n, pc, ...o });
const item = (id: string): Piece => ({ key: `item:${id}`, text: id, reason: 'new', stage: 'glance' });
const def = (kind: RoundDef['kind'], pieces: Piece[]): RoundDef => ({
  id: 'r', kind, by: 'a', docs: 'h', docList: [], core: { key: 'c', ids: [] }, block: 1000,
  sample: { percent: 10, least: 5 }, pieces,
});
const look = (id: string, result: LookedItem['result'], same: boolean, extra: Partial<LookedItem> = {}): LookedItem =>
  ({ item: id, result, same, docs: ['d1'], ...extra });
const looked = (items: LookedItem[], pc = 'a') => L({ looked: { round: 'r', items } }, pc);
const needs = (kind: RoundDef['kind'], pieces: Piece[], ...lines: RLine[]) => {
  const v = view([L({ plan: def(kind, pieces) }), ...lines]);
  const R = v.rounds.get('r')!;
  const facts = factsOf(v, R);
  return R.pieces.map((p) => need(R, facts, p));
};
const many = (count: number) => Array.from({ length: count }, (_, i) => item(`i${i}`));

describe('a look that passed an item but whose result was never written', () => {
  it('a new item looks again, so its pass is written; an item with a recorded result in a quick check does not', () => {
    const pieces = many(30);
    const lines = looked(pieces.map((p) => look(p.key.slice(5), 'ok', true)));
    expect(needs('first', pieces, lines).filter((x) => x === 'glance').length).toBe(30);
    const recorded = looked(pieces.map((p) => look(p.key.slice(5), 'ok', true, { was: 'ok' })));
    expect(needs('quick', pieces, recorded).filter((x) => x === 'glance')).toEqual([]);
  });
});

describe('a PC that looks again at an item whose pass was never written', () => {
  it('a re-look that flags the item replaces its earlier look, so the item goes to the standard model', () => {
    const pieces = many(1);
    const first = looked([look('i0', 'ok', true)]);
    const again = looked([look('i0', 'finding', false)]);
    expect(needs('first', pieces, first, again)).toEqual(['check']);
  });
});

describe('two PCs that looked at the same item and disagree', () => {
  it('a pass written by one PC does not settle an item the counted look flagged', () => {
    const pieces = many(1);
    const flagged = looked([look('i0', 'finding', false)], 'a');
    const pass = L({ item: 'i0', result: 'ok', round: 'r', pass: true }, 'b');
    expect(needs('first', pieces, flagged, pass)).toEqual(['check']);
    const settled = L({ item: 'i0', result: 'finding', round: 'r' }, 'a');
    expect(needs('first', pieces, flagged, pass, settled)).toEqual([null]);
  });

  it('a pass with no look yet leaves the sample unknown, so no PC draws a sample the others would not', () => {
    const pieces = many(8);
    const passes = pieces.map((p) => L({ item: p.key.slice(5), result: 'ok', round: 'r', pass: true }, 'b'));
    const v = view([L({ plan: def('first', pieces) }), ...passes]);
    const R = v.rounds.get('r')!;
    expect(sampled(R, factsOf(v, R), 'item:i0')).toBeNull();
  });
});
