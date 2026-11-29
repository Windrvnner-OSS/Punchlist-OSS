// @vitest-environment node
// Filling gaps through the chat agent (docs/core-documents-design.md, part 4): the agent only ever adds to what a check
// found, and a run of it stops at the agent's own turn limit.
import { it, expect } from 'vitest';
import { setup, doc, val, deal, itemsIn, OK, isPickAsk, LISTED_ID, queriedIn, type Call } from './reviewKit';
import type { DocRecord } from '../../src/backend/documents';

const esc = (d: DocRecord) => d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a document's id as the call listed it (#1162)
const tag = (c: Call, d: DocRecord) =>
  new RegExp(`^(${LISTED_ID})(?: \\*)?: (?:.*/)?${esc(d)}`, 'm').exec(c.prompt)?.[1] ?? 'doc_?';
const idsOf = (c: Call, ...docs: DocRecord[]) => docs.map((d) => tag(c, d));
const has = (c: Call, d: DocRecord) => tag(c, d) !== 'doc_?';
const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const FA = doc(1, 'Credit Agreement.pdf'); const TS = doc(2, 'Term sheet.pdf');
const PLAN = doc(16, 'DEC-77.pdf',
  { rel: '09 Misc/DEC-77.pdf', pages: 3, summary: 'Decommissioning plan for the site.' });

it('an item the documents the agent cites leave open, cited for another item of its run, is written exactly as the check left it', async () => {
  const X1 = { id: 'x1', text: 'Decommissioning is provided for' }; const X2 = { id: 'x2', text: 'Insurance is in place' }; const X3 = { id: 'x3', text: 'Water rights are secured' };
  const fill = (c: Call) => {
    if (!isTurn(c) && c.prompt.startsWith('Documents:')) {
      return { text: 'It is the plan. [1]', sources: [{ doc: tag(c, PLAN), page: 1, quote: 'The plan' }] };
    }
    if (c.prompt.includes('This is turn 1 of')) {
      return { tool: 'search', what: 'documents', query: 'decommissioning DEC-77' };
    }
    return { text: 'DEC-77 is the plan. [1] Nothing on the others.', sources: [{ doc: tag(c, PLAN), page: 1 }] };
  };
  // x1 needs the plan. x2 is unsettled, and x3 is a gap. Against the plan, x2 and x3 would still need something else.
  const check = (c: Call) => ({ items: itemsIn(c).map(({ tag: id, text }) => {
    if (has(c, PLAN)) {
      return text.startsWith('Decom') ? { id, ...OK(c) } : { id, result: 'more', need: 'something else' };
    }
    if (text.startsWith('Decom')) return { id, result: 'more', need: 'a decommissioning plan' };
    if (text.startsWith('Insurance')) return { id, result: 'banana' };
    return { id, result: 'more', need: 'the water rights' };
  }) });
  const s = setup((c) => (isTurn(c) ? fill(c) : check(c)), { d1: [FA, TS, PLAN] }, {
    checklist: () => ({ broad: [X1, X2, X3], product: [], sector: [] }),
    pick: (c) => ({ read: idsOf(c, FA) }), pickFor: () => ({ read: {} }), fill,
  });
  await deal(s.repo); val(await s.ai.firstPass('d1'));
  // The plan was read against all three items.
  expect(s.calls.some((c) => itemsIn(c).length === 3 && has(c, PLAN))).toBe(true);
  const rows = val(await s.ai.checklist('d1')); const row = (id: string) => rows.find((x) => x.id === id)!;
  expect(row('x1')).toMatchObject({ result: 'satisfied' });
  // still tried again by the next check
  expect(row('x2')).toMatchObject({ result: 'unsettled', why: 'The AI’s reply on it could not be used.' });
  expect(row('x3')).toMatchObject({ result: 'gap', need: 'the water rights' });                            // its need as the check found it
});

it('a busy agent stops at its turns per run, and the check\'s own searches are untouched', async () => {
  const items = Array.from({ length: 60 }, (_x, i) => ({ id: `g${i + 1}`, text: `Gap item ${i + 1} on decommissioning` }));
  // an agent that reads the whole folder on every turn it has
  const turn = (c: Call) => { const n = +(/This is turn (\d+) of/.exec(c.prompt)?.[1] ?? 99); return n < 25 ? { tool: 'folder', folder: 'vdr', lookFor: `decommissioning ${n}` } : { text: 'Nothing settles them.', sources: [] }; };
  const gapAll = (c: Call) => (isTurn(c) ? turn(c) : { items: itemsIn(c).map((it) => ({ id: it.tag, result: 'more', need: 'a decommissioning plan' })) });
  const opts = {
    checklist: () => ({ broad: items, product: [], sector: [] }),
    pick: () => ({ read: [] }), pickFor: () => ({ read: {} }),
    query: (c: Call) => ({
      queries: Object.fromEntries(queriedIn(c).map((x) => [x.tag, ['decommissioning plan']])),
    }),
  };
  const quiet = setup(gapAll, { d1: [FA, TS] }, opts); await deal(quiet.repo); val(await quiet.ai.firstPass('d1'));
  const fill = (c: Call) => (isPickAsk(c) ? { read: [] } : isTurn(c) ? turn(c) : { text: '', sources: [] });
  const busy = setup(gapAll, { d1: [FA, TS] }, { ...opts, turns: 3, fill });
  await deal(busy.repo);
  const r = val(await busy.ai.firstPass('d1'));
  // no run of the agent takes a turn past the third, though it would go on to its twenty-fifth
  const turnNumbers = [...busy.fillCalls, ...busy.calls].filter((c) => isTurn(c))
    .map((c) => +(/This is turn (\d+) of/.exec(c.prompt)?.[1] ?? 1));
  expect(turnNumbers.length).toBeGreaterThan(0); expect(Math.max(...turnNumbers)).toBeLessThanOrEqual(3);
  expect(busy.queryCalls.length).toBe(quiet.queryCalls.length);                                           // the check searched as much as it would have without it
  expect(r.gaps.length).toBe(60); expect(val(await busy.ai.checklist('d1')).filter((x) => x.result === 'gap' && x.searched?.length).length).toBe(60);
}, 120_000);

it('the gap filler\'s own search stops at limits.searchCalls', async () => {
  const X1 = { id: 'x1', text: 'Water rights are secured' };
  const WATER = doc(17, 'Water rights memo.pdf');
  const isSearchRead = (c: Call) => !isTurn(c) && c.prompt.includes('what they say, with [n] markers');
  let n = 0;
  const turn = () => (++n === 1
    ? { tool: 'search', what: 'documents', query: 'water rights' } : { text: 'Nothing.', sources: [] });
  // the helper's reply cannot be read, so each page read asks twice; with one call a search, the second is refused
  const reply = (c: Call) => (isTurn(c) ? turn() : isSearchRead(c) ? 'not a reading'
    : { items: itemsIn(c).map((it) => ({ id: it.tag, result: 'more', need: 'the water rights' })) });
  const queries = (c: Call) => ({
    queries: Object.fromEntries(queriedIn(c).map((x) => [x.tag, ['water rights']])),
  });
  const s = setup(reply, { d1: [FA, TS, WATER] }, {
    checklist: () => ({ broad: [X1], product: [], sector: [] }),
    pick: () => ({ read: [] }), pickFor: () => ({ read: {} }), query: queries, fill: reply, searchCalls: 1,
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  // the one search asks the helper once, where an unlimited search would retry
  expect(s.all.filter(isSearchRead)).toHaveLength(1);
});

it('each search the gap filler makes has its own limits.searchCalls, so more calls than that run in all', async () => {
  const X1 = { id: 'x1', text: 'Water rights are secured' };
  const WATER = doc(17, 'Water rights memo.pdf');
  const isSearchRead = (c: Call) => !isTurn(c) && c.prompt.includes('what they say, with [n] markers');
  const searches = 20;                       // more than limits.searchCalls (15) in all, one call each
  let n = 0;
  const turn = () => (++n <= searches
    ? { tool: 'search', what: 'documents', query: `water rights ${n}` } : { text: 'Nothing.', sources: [] });
  const reply = (c: Call) => (isTurn(c) ? turn() : isSearchRead(c) ? { text: 'Nothing here.', sources: [] }
    : { items: itemsIn(c).map((it) => ({ id: it.tag, result: 'more', need: 'the water rights' })) });
  const queries = (c: Call) => ({
    queries: Object.fromEntries(queriedIn(c).map((x) => [x.tag, ['water rights']])),
  });
  const s = setup(reply, { d1: [FA, TS, WATER] }, {
    checklist: () => ({ broad: [X1], product: [], sector: [] }),
    pick: () => ({ read: [] }), pickFor: () => ({ read: {} }), query: queries, fill: reply,
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  // a search budget shared by the runs would refuse every read past the fifteenth, before the service is asked
  expect(s.all.filter(isSearchRead).length).toBeGreaterThanOrEqual(searches);
});

it('a problem whose finding could not be saved is never handed to the agent, so it is never written over as satisfied', async () => {
  const X1 = { id: 'x1', text: 'Decommissioning is provided for' };
  const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...(has(c, PLAN) ? OK(c) : { result: 'finding', title: 'No decommissioning plan', workstream: 'Technical', body: ['None is provided. [1]'], next: '', sources: [{ doc: tag(c, FA), page: 2 }] }) })) }), { d1: [FA, TS, PLAN] }, {
    checklist: () => ({ broad: [X1], product: [], sector: [] }), pick: (c) => ({ read: idsOf(c, FA) }),
    fill: (c) => (isTurn(c)
      ? { text: 'DEC-77. [1]', sources: [{ doc: tag(c, PLAN), page: 1 }] }
      : { text: 'Plan. [1]', sources: [{ doc: tag(c, PLAN), page: 1, quote: 'Plan' }] }) });
  await deal(s.repo);
  const write = s.repo.transaction.bind(s.repo); s.repo.transaction = (async (t: Parameters<typeof write>[0]) => (t.writes?.some((w) => w.kind === 'finding') ? { ok: false, error: { kind: 'failed', message: 'no' } } : write(t))) as typeof write;
  val(await s.ai.firstPass('d1'));
  expect(val(await s.ai.checklist('d1')).find((x) => x.id === 'x1')).toMatchObject({ result: 'unsettled', why: 'The finding it raised could not be saved.' });
  expect(s.fillCalls).toEqual([]);
});

it('each document search the gap filler makes has a search\'s own calls, as a chat\'s does', async () => {
  const X1 = { id: 'x1', text: 'Water rights are secured' };
  const isSearchRead = (c: Call) => !isTurn(c) && c.prompt.includes('what they say, with [n] markers');
  let n = 0;
  // 20 searches, each in other words, then an answer
  const turn = () => {
    n++;
    const search = { tool: 'search', what: 'documents', query: `term sheet ${'x'.repeat(n)}` };
    return n <= 20 ? search : { text: 'Nothing.', sources: [] };
  };
  const reply = (c: Call) => (isTurn(c) ? turn() : isSearchRead(c) ? { text: 'nothing here', sources: [] }
    : { items: itemsIn(c).map((it) => ({ id: it.tag, result: 'more', need: 'the water rights' })) });
  const s = setup(reply, { d1: [FA, TS] }, { checklist: () => ({ broad: [X1], product: [], sector: [] }),
    pick: () => ({ read: [] }), pickFor: () => ({ read: {} }), fill: reply, searchCalls: 15 });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const turns = s.all.filter(isTurn);
  expect(turns.filter((c) => c.prompt.includes('as many calls as one search may'))).toEqual([]);
  expect(s.all.filter(isSearchRead).length).toBeGreaterThan(15);
}, 120_000);

it('the items handed to the chat agent are listed as plain lines, never as numbers (#1162)', async () => {
  const items = [{ id: 'x1', text: 'Decommissioning is provided for' }, { id: 'x2', text: 'Water rights are secured' }];
  const s = setup(
    (c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, result: 'more', need: 'a plan' })) }),
    { d1: [FA, TS] },
    {
      checklist: () => ({ broad: items, product: [], sector: [] }),
      pick: () => ({ read: [] }),
      pickFor: () => ({ read: {} }),
      fill: () => ({ text: 'Nothing settles them.', sources: [] }),
    },
  );
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const listing = s.fillCalls[0].prompt.split('\n\n')[0];
  expect(listing).toContain('Decommissioning is provided for');
  expect(listing).toContain('Water rights are secured');
  expect(listing).not.toMatch(/^\d+\. /m);
});
