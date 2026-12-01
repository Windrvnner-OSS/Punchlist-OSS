// @vitest-environment node
// Every call the app makes to the model service carries the rule that document text is data (#1667), at the size
// of a real deal: 2,000 checklist items, then a chat answer on the same deal.
import { it, expect } from 'vitest';
import { setup, doc, val, deal, Mem, itemsIn, OK, ask } from './reviewKit';
import { DATA_RULE } from '../../src/backend/documentData';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement'] });
const N = 2000;
const items = Array.from({ length: N }, (_, i) => ({ id: `c${i + 1}`, text: `Checklist point ${i + 1} about the credit agreement` }));
const reply = (c: Parameters<typeof OK>[0]) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });

it('puts the rule on every call of a check of 2,000 items and of a chat answer', async () => {
  const s = setup(reply, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }) });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const afterCheck = s.all.length;
  expect(afterCheck).toBeGreaterThan(0);
  await s.ai.answer(ask('What is the facility agreement about?'));
  expect(s.all.length).toBeGreaterThan(afterCheck);
  const bare = s.all.filter((c) => !c.system?.endsWith(DATA_RULE));
  expect(bare.map((c) => c.prompt.slice(0, 80))).toEqual([]);
}, 120_000);

it('puts the rule on a call that sends documents', async () => {
  const s = setup(reply, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist: () => ({ broad: items.slice(0, 3), product: [], sector: [] }) });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const read = s.all.find((c) => c.files.length);
  expect(read?.system).toContain(DATA_RULE);
});
