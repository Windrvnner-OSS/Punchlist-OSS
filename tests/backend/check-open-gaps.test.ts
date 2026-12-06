// @vitest-environment node
// Every check rechecks every open gap with the standard model, however few passes the sample draws, and even when the
// documents have not changed since the gap was searched for. The spot check of a flat 5 is drawn from the other
// passes, and gaps are not counted in it.
import { it, expect } from 'vitest';
import { setup, doc, val, deal, Mem, itemsIn, OK, agentReads, type Call } from './reviewKit';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement'] });
const N = 2000;
const items = Array.from({ length: N }, (_, i) =>
  ({ id: `c${i + 1}`, text: `Checklist point ${i + 1} about the credit agreement` }));
/** every 20th item is a gap (100 of them); the rest are satisfied */
const isGap = (it: { text: string }) => +/point (\d+)/.exec(it.text)![1] % 20 === 0;

const flags = (it: { text: string }) => (isGap(it) ? 'gap' as const : undefined);
/** the stand-in agent searches the data room before it answers, so a gap it leaves open carries a search trail */
const searching = () => {
  const usual = agentReads({ d1: [FA] }, flags);
  return (c: Call) => {
    const answer = usual(c);
    const asksOfAGap = /point \d*[02468]0 about/.test(c.prompt) && /This is turn 1 of/.test(c.prompt);
    return asksOfAGap ? { tool: 'find', query: 'credit agreement' } : answer;
  };
};

it('Check again rechecks all 100 open gaps of 2,000 items on unchanged documents, and samples the oks', async () => {
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [FA] }, {
    flags, agent: searching(), shared: new Mem(), installId: 'pc',
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const searchedBefore = s.agentCalls.length;
  const numbersIn = (c: { prompt: string }) => [...c.prompt.matchAll(/point (\d+) about/g)].map((m) => +m[1]);
  const gapsIn = (calls: { prompt: string }[]) =>
    new Set(calls.flatMap(numbersIn).filter((k) => k % 20 === 0)).size;
  const r = val(await s.ai.checkAll({ dealId: 'd1' }));
  expect(r.unchecked).toEqual({ items: 0, findings: 0 });
  // the gaps were searched for again, though nothing in the data room changed
  expect(gapsIn(s.agentCalls.slice(searchedBefore))).toBe(100);
  // the spot check is the flat 5 of the oks; the 100 gap rechecks are not in it
  expect(r.sample).toEqual({ size: 5, overturned: 0 });
  // a deep check searches for them again too
  const deepFrom = s.agentCalls.length;
  val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
  expect(gapsIn(s.agentCalls.slice(deepFrom))).toBe(100);
}, 120_000);
