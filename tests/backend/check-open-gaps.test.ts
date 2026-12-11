// @vitest-environment node
// Every check searches for every open gap again, however few passes the spot check draws, and even when the
// documents have not changed since the gap was searched for. The spot check of a flat 5 is drawn from the other
// passes, and gaps are not counted in it.
import { describe, it, expect } from 'vitest';
import { withEvidenceDocs } from './evidenceDocsKit';
import type { AiDocs } from '../../src/backend/ai';
import { setup, doc, val, deal, Mem, itemsIn, OK, agentReads, type Call, recordMatches } from './reviewKit';

const rowsOf = async (s: ReturnType<typeof setup>) => val(await s.ai.checklist('d1'));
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

describe('rechecks 100 open gaps of 2,000 items on unchanged documents', { concurrent: false, shuffle: false }, () => {
  let s: ReturnType<typeof setup>;
  const numbersIn = (call: { prompt: string }) => [...call.prompt.matchAll(/point (\d+) about/g)].map((m) => +m[1]);
  const gapsIn = (calls: { prompt: string }[]) =>
    new Set(calls.flatMap(numbersIn).filter((number) => number % 20 === 0)).size;

  it('checks all 2,000 items in a first pass', async () => {
    s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: [FA] }, {
      flags, agent: searching(), shared: new Mem(), installId: 'pc',
      checklist: () => ({ broad: items, product: [], sector: [] }),
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
  }, 20_000);

  it('checks every open gap again and spot-checks only the satisfied items', async () => {
    const searchedBefore = s.agentCalls.length;
    const result = val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(result.unchecked).toEqual({ items: 0, findings: 0 });
    expect(gapsIn(s.agentCalls.slice(searchedBefore))).toBe(100);
    expect(result.sample).toEqual({ size: 5, overturned: 0 });
  }, 20_000);

  it('checks all the open gaps again in a deep check', async () => {
    const deepFrom = s.agentCalls.length;
    val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(gapsIn(s.agentCalls.slice(deepFrom))).toBe(100);
  }, 20_000);
});

it('a gap keeps its search trail when the search for it again cannot be read', async () => {
  let ids: string[] = [];
  let query = 'zeta insurance';
  const agent = (c: Call) => {
    if (/This is turn 1 of/.test(c.prompt)) {
      ids = recordMatches(c.prompt).map((m) => m[1]);
      return { tool: 'find', query };
    }
    return { items: ids.map((id) => ({ id, result: 'gap', need: 'the zeta insurance policy' })) };
  };
  const item = { broad: [{ id: 'c1', text: 'Zeta insurance is bound' }], product: [], sector: [] };
  const docs = [doc(1, 'Datum.pdf', { words: ['datum'] })];
  const service: AiDocs = withEvidenceDocs({
    attachedRoom: () => 'Attachments', records: () => docs,
    wanted: async (_d, want) => docs.filter((r) => want.includes(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
  });
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: docs }, {
    shared: new Mem(), installId: 'pc', docs: service, agent, checklist: () => item,
  } as never);
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const trail = (await rowsOf(s))[0].searched;
  expect(trail).toEqual([{ q: 'zeta insurance', n: 0 }]);
  // the agent's replies cannot be read on the next check
  const original = s.svc.complete.bind(s.svc);
  s.svc.complete = async (input) => (input.system?.includes('You are checking a batch') ? 'Sorry?' : original(input));
  val(await s.ai.checkAll({ dealId: 'd1' }));
  const after = (await rowsOf(s))[0];
  expect(after).toMatchObject({ result: 'gap' });
  expect(after.searched).toEqual(trail);
});

it('a gap keeps the searches of this check when its second search cannot be read', async () => {
  let ids: string[] = [];
  let query = 'zeta insurance';
  const agent = (c: Call) => {
    if (/This is turn 1 of/.test(c.prompt)) {
      ids = recordMatches(c.prompt).map((m) => m[1]);
      return { tool: 'find', query };
    }
    return { items: ids.map((id) => ({ id, result: 'gap', need: 'the zeta insurance policy' })) };
  };
  const item = { broad: [{ id: 'c1', text: 'Zeta insurance is bound' }], product: [], sector: [] };
  const docs = [doc(1, 'Datum.pdf', { words: ['datum'] })];
  const service: AiDocs = withEvidenceDocs({
    attachedRoom: () => 'Attachments', records: () => docs,
    wanted: async (_d, want) => docs.filter((r) => want.includes(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
  });
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), { d1: docs }, {
    shared: new Mem(), installId: 'pc', docs: service, agent, checklist: () => item,
  } as never);
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  // in the next check the look reads (two agent replies), then the repeat search's replies cannot be read
  query = 'zeta board';
  const original = s.svc.complete.bind(s.svc);
  let agentReplies = 0;
  s.svc.complete = async (input) => (input.system?.includes('You are checking a batch') && ++agentReplies > 2
    ? 'Sorry?' : original(input));
  val(await s.ai.checkAll({ dealId: 'd1' }));
  expect((await rowsOf(s))[0].searched).toEqual([{ q: 'zeta board', n: 0 }]);
});
