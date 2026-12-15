// @vitest-environment node
// A first pass that already finished is asked for again (a host that stopped before the follow-up was settled): it
// finds nothing to do, calls no model and writes nothing, so the replay costs nothing (#1739).
import { expect, it } from 'vitest';
import { deal, doc, itemsIn, Mem, OK, setup, val, type Call } from './reviewKit';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'margin'] });
const okAll = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const ITEMS = ['The offtake agreement is signed', 'The margin is agreed'].map((text, k) => ({ id: `i${k + 1}`, text }));
const checklist = () => ({ broad: ITEMS, product: [], sector: [] });

it('replays a finished first pass with no model call and nothing written', async () => {
  const s = setup(okAll, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const asked = s.calls.length;
  expect(asked).toBeGreaterThan(0);
  const replay = val(await s.ai.firstPass('d1'));
  expect(s.calls.length).toBe(asked);
  expect(replay).toMatchObject({ written: [], marked: [] });
});

it('a first pass after a full check makes no model call and writes nothing', async () => {
  const s = setup(okAll, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist });
  await deal(s.repo);
  val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
  const asked = s.calls.length;
  expect(asked).toBeGreaterThan(0);
  const pass = val(await s.ai.firstPass('d1'));
  expect(s.calls.length).toBe(asked);
  expect(pass).toMatchObject({ written: [], marked: [] });
});
