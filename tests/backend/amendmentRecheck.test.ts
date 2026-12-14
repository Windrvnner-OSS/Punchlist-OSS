// @vitest-environment node
// #62: Check Again must read a newly indexed amendment / side letter of a document an item already cites, before it
// renews "satisfied". Quick and deep recheck, no arrival classifier selection (the manual Check Again path).
// New superseding evidence is read with the item, never silently re-confirmed on the original.
import { describe, it, expect } from 'vitest';
import {
  affectedMatching, agentReads, deal, doc, itemsIn, Mem, OK, sentNames, setup, val, type Call,
} from './reviewKit';

const FA = doc(1, 'Executed Facility Agreement.pdf', {
  words: ['facility', 'agreement', 'reserve', 'debt', 'service'],
});
const OM = doc(2, 'Operations and Maintenance Agreement.pdf', { words: ['operations', 'maintenance', 'availability'] });
const SIDE = doc(3, 'Side Letter to Executed Facility Agreement.pdf',
  { words: ['side', 'letter', 'facility', 'agreement', 'reserve', 'two', 'months'] });
const list = () => ({
  broad: [{ id: 'c1', text: 'A six-month debt service reserve is required under the facility agreement' }],
  product: [], sector: [],
});
const okAll = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
// the fast model, asked which settled items the new documents could change, names the item the side letter bears on
const affects = (c: Call) => affectedMatching(c, /debt service/i);

async function settledThenAmended(deep: boolean) {
  const recs = { d1: [FA, OM] };
  const s = setup(okAll, recs, {
    shared: new Mem(), installId: 'pc', checklist: list, agent: agentReads(recs), affects,
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(val(await s.ai.checklist('d1'))[0].result).toBe('satisfied'); // precondition: settled on the original
  recs.d1 = [FA, OM, SIDE]; // the side letter is indexed afterwards
  const before = s.all.length;
  val(await s.ai.checkAll({ dealId: 'd1', deep }));
  await s.ai.settled();
  const asked = s.all.slice(before);
  const sentAny = asked.some((c) => (c.files ?? []).length && sentNames(c).includes(SIDE.name))
    || asked.some((c) => c.prompt.includes(SIDE.docId) && itemsIn(c).length);
  return { s, asked, sentAny, row: val(await s.ai.checklist('d1'))[0] };
}

describe('#62 a newly indexed side letter of a cited agreement is read by Check Again', () => {
  it.each([['quick', false], ['deep', true]] as const)('%s recheck sends the side letter', async (_name, deep) => {
    const { asked, sentAny, row } = await settledThenAmended(deep);
    expect(asked.length, 'the recheck asked the model something').toBeGreaterThan(0);
    expect(sentAny, 'the side letter reached a model call for the item').toBe(true);
    expect(row.result).toBeDefined();
  });
});
