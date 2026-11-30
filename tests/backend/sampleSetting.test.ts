// @vitest-environment node
// The size of the standard model's sample of passes is a setting in the control file, and a round carries the size it
// started with, so every PC draws the same sample whatever its own control file says (#1553).
import { describe, it, expect } from 'vitest';
import { view, factsOf, need, type RLine, type RoundDef, type Piece } from '../../src/backend/rounds';
import { control } from '../../src/control';
import { setup, doc, val, deal, Mem, itemsIn, OK, checkLines } from './reviewKit';

let n = 0;
const L = (o: Partial<RLine>, pc = 'a'): RLine => ({ at: '2026-11-12T09:00:00.000Z', n: ++n, pc, ...o });
const item = (id: string): Piece => ({ key: `item:${id}`, text: id, reason: 'new', stage: 'glance' });
const def = (pieces: Piece[], more: Partial<RoundDef> = {}): RoundDef => ({
  id: 'r', kind: 'first', by: 'a', docs: 'h', docList: [], core: { key: 'c', ids: [] }, block: 1000, pieces, ...more,
});

/** how many of `count` passed items a round with this plan draws for the standard model */
function drawnOf(count: number, more: Partial<RoundDef>): number {
  const pieces = Array.from({ length: count }, (_, i) => item(`i${i}`));
  const looked = pieces.map((p) => ({ item: p.key.slice(5), result: 'ok' as const, same: true, was: 'ok' as const, docs: ['d'] }));
  const passes = pieces.map((p) => L({ item: p.key.slice(5), result: 'ok', round: 'r', pass: true }));
  const v = view([L({ plan: def(pieces, more) }), L({ looked: { round: 'r', items: looked } }), ...passes]);
  const round = v.rounds.get('r')!;
  const facts = factsOf(v, round);
  return round.pieces.filter((p) => need(round, facts, p) === 'sample').length;
}

describe('the size of the sample', () => {
  it('ships as a tenth of the passes, at least five, in the control file', () => {
    expect(control.limits.samplePercent).toBe(10);
    expect(control.limits.sampleLeast).toBe(5);
  });

  it('is the round\'s own percent of the passes, rounded up, and never fewer than its least', () => {
    expect(drawnOf(40, { sample: { percent: 25, least: 2 } })).toBe(10);
    expect(drawnOf(7, { sample: { percent: 10, least: 2 } })).toBe(2);
    expect(drawnOf(3, { sample: { percent: 10, least: 8 } })).toBe(3);
    expect(drawnOf(40, { sample: { percent: 100, least: 1 } })).toBe(40);
  });

  it('is a tenth, at least five, for a round planned before the setting existed', () => {
    expect(drawnOf(40, {})).toBe(5);
    expect(drawnOf(200, {})).toBe(20);
  });
});

describe('a round starts with the control file\'s sample size', () => {
  async function planned(more: { samplePercent?: number; sampleLeast?: number }) {
    const shared = new Mem();
    const items = [{ id: 'c1', text: 'The margin is as agreed' }];
    const s = setup((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }), { d1: [doc(1, 'A.pdf')] }, {
      shared, installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }), ...more,
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    return checkLines(shared).filter((line) => line.plan).map((line) => line.plan.sample);
  }

  it('writes the control file\'s values into its plan', async () => {
    const samples = await planned({});
    expect(samples).toEqual([{ percent: control.limits.samplePercent, least: control.limits.sampleLeast }]);
  });

  it('writes the values it was given in their place', async () => {
    expect(await planned({ samplePercent: 25, sampleLeast: 2 })).toEqual([{ percent: 25, least: 2 }]);
  });
});
