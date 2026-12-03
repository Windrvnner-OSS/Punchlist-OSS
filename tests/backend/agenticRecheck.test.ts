// @vitest-environment node
// A finding's recheck and a reassessment read what the finding cites and what the check agent chooses to read;
// no document is picked for them by shared words (#1442).
import { describe, it, expect } from 'vitest';
import type { Checklist } from '../../src/backend/ai';
import {
  setup, deal, finding, question, val, doc, agentReads, itemsIn, OK, sentNames, Mem, checkLines, type Call,
} from './reviewKit';
import { roomPath } from '../../src/backend/roomPath';

const CREDIT = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });
const NOTICE = doc(2, 'Waiver letter.pdf', { summary: 'Letter about a waiver.' });
/** shares the words "lock-up" and "differs" with the finding below, and the agent never opens it */
const WORDY = doc(3, 'Lock-up differs memo.pdf', {
  summary: 'Lock-up differs between drafts.', keywords: ['lock-up'],
});
const TITLE = 'Lock-up differs';
const SOURCES = [{ doc: CREDIT.name, loc: 'p. 14', docId: CREDIT.docId }];
const isRecheck = (c: Call) => c.prompt.includes('was raised on the deal earlier');

/** a stand-in agent that reads `docs` for a finding's recheck and answers; for anything else, as usual */
function agentThatReads(recs: Parameters<typeof agentReads>[0], docs: string[]) {
  const usual = agentReads(recs);
  return (c: Call) => {
    if (!isRecheck(c)) return usual(c);
    if (/This is turn 1 of/.test(c.prompt)) {
      const rooms = Object.values(recs).flat();
      return { tool: 'read', docs: docs.map((name) => roomPath(rooms.find((r) => r.name === name)!)) };
    }
    const [id] = [...c.prompt.matchAll(/^(f_\w+): /gm)].map((m) => m[1]);
    return { items: [{ id, result: 'ok' }] };
  };
}

describe('a recheck of a finding picks nothing by shared words', () => {
  it('after a response: the agent chooses, and a document that only shares words is not read', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const s = setup(() => ({}), recs, {
      shared: new Mem(), installId: 'pc',
      agent: agentThatReads(recs, [NOTICE.name]),
      hears: () => ({ affected: ['f_1 q_12'] }),
      verify: () => ({ stands: true }),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    await question(s.repo, 'q_12', 12, 'Which lock-up ratio was agreed?', 'It is 1.25x.', {
      respondedBy: 'Counsel', responded: '2026-11-10',
    });
    val(await s.ai.responses('d1'));
    expect(s.verifyCalls.length).toBeGreaterThan(0);
    for (const c of s.verifyCalls) {
      expect(sentNames(c)).toEqual(['Credit Agreement.pdf', 'Waiver letter.pdf']);
    }
    // the agent ran once for the fast and the standard look together
    expect(s.agentCalls.filter(isRecheck).length).toBeGreaterThan(0);
  });
});

describe('a reassessment picks nothing by shared words', () => {
  it('reads what the finding cites and what the agent chose, and asks for no pick', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const s = setup(() => ({ body: ['Still so. [1]'], sources: [] }), recs, {
      library: [], agent: agentThatReads(recs, [NOTICE.name]),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(s.calls.length).toBeGreaterThan(0);
    expect(sentNames(s.calls[0])).toEqual(['Credit Agreement.pdf', 'Waiver letter.pdf']);
  });

  it('says the service could not be reached when the agent cannot run', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const down = () => Object.assign(new Error('The service could not be reached'), { code: 'unreachable' });
    const s = setup(() => ({ body: ['x'], sources: [] }), recs, {
      library: [],
      agent: (c: Call) => { if (isRecheck(c)) throw down(); return agentReads(recs)(c); },
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    const r = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(r.ok).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it('keeps the finding’s own documents first and never sends more than the call holds', async () => {
    const extra = [4, 5, 6, 7].map((n) => doc(n, `Agent pick ${n}.pdf`, { summary: `Read by the agent ${n}.` }));
    const recs = { d1: [CREDIT, ...extra] };
    const s = setup(() => ({ body: ['x'], sources: [] }), recs, {
      library: [], width: 3, agent: agentThatReads(recs, extra.map((r) => r.name)),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    const sent = sentNames(s.calls[0]);
    expect(sent.length).toBeLessThanOrEqual(3);
    expect(sent).toContain('Credit Agreement.pdf');
  });

  it('reads every one of the finding’s own documents even when they exceed the call width', async () => {
    const own = Array.from({ length: 5 }, (_, i) => doc(100 + i, `Cited ${i}.pdf`));
    const recs = { d1: [CREDIT, ...own] };
    const s = setup(() => ({ body: ['x'], sources: [] }), recs, {
      library: [], width: 2, agent: agentThatReads(recs, []),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: own.map((r) => ({ doc: r.name, loc: 'p. 1', docId: r.docId })) });
    await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(sentNames(s.calls[0])).toEqual(own.map((r) => r.name).sort());
  });

  it('says there is nothing to reassess it against when it cites nothing and the agent reads nothing', async () => {
    const recs = { d1: [NOTICE, WORDY] };
    const s = setup(() => ({ body: ['x'], sources: [] }), recs, { library: [], agent: agentThatReads(recs, []) });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: [] });
    const r = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(r.ok).toBe(false);
    expect(s.calls).toEqual([]);
  });
});

describe('the responses recheck, further', () => {
  /** a deal with one finding and a response on its question that the fast model says bears on it */
  async function heard(agentDocs: string[], verify: (c: Call) => unknown, sources: object[] = SOURCES) {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const s = setup(() => ({}), recs, {
      shared: new Mem(), installId: 'pc', agent: agentThatReads(recs, agentDocs),
      hears: () => ({ affected: ['f_1 q_12'] }), verify,
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources });
    await question(s.repo, 'q_12', 12, 'Which lock-up ratio was agreed?', 'It is 1.25x.', {
      respondedBy: 'Counsel', responded: '2026-11-10',
    });
    return s;
  }
  const firstTurns = (calls: Call[]) => calls.filter((c) => isRecheck(c) && /This is turn 1 of/.test(c.prompt));

  it('asks the agent once for the fast look and the standard look together', async () => {
    const s = await heard([NOTICE.name], () => ({ stands: false }));
    val(await s.ai.responses('d1'));
    expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']);
    expect(firstTurns(s.agentCalls)).toHaveLength(1);
  });

  it('looks at nothing when the finding cites nothing and the agent reads nothing', async () => {
    const s = await heard([], () => ({ stands: false }), []);
    val(await s.ai.responses('d1'));
    expect(s.verifyCalls).toEqual([]);
  });

  it('counts a finding as not looked at when the fast look doubts and the standard look cannot be read', async () => {
    const s = await heard([NOTICE.name], (c) => (c.model === 'fast' ? { stands: false } : { stands: 'maybe' }));
    const r = val(await s.ai.responses('d1'));
    expect(r.marked).toEqual([]);
    expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']);
  });

  it('is not answered when the service cannot be reached for the agent', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const down = () => Object.assign(new Error('The service could not be reached'), { code: 'unreachable' });
    const s = setup(() => ({}), recs, {
      shared: new Mem(), installId: 'pc', hears: () => ({ affected: ['f_1 q_12'] }), verify: () => ({ stands: false }),
      agent: (c: Call) => { if (isRecheck(c)) throw down(); return agentReads(recs)(c); },
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    await question(s.repo, 'q_12', 12, 'Which lock-up ratio was agreed?', 'It is 1.25x.', {
      respondedBy: 'Counsel', responded: '2026-11-10',
    });
    const r = await s.ai.responses('d1');
    expect(r.ok).toBe(false);
    expect(s.verifyCalls).toEqual([]);
  });
});

const LIST: Checklist = {
  broad: Array.from({ length: 12 }, (_, i) => ({ id: `i${i + 1}`, text: `Point ${i + 1} is in order` })),
  product: [],
  sector: [],
};
const settled = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const arrival = (n: number) => doc(n, `Offtake notice ${n}.pdf`, { summary: `Notice number ${n} about the offtake.` });
const unreachable = () => Object.assign(new Error('The service could not be reached'), { code: 'unreachable' });
const pathOf = (recs: Record<string, ReturnType<typeof doc>[]>, name: string) =>
  roomPath(Object.values(recs).flat().find((r) => r.name === name)!);
/** an agent whose first turn on a recheck reads the paths `reads()` gives at that moment */
function agentThatReadsNow(recs: Record<string, ReturnType<typeof doc>[]>, reads: () => string[]) {
  const usual = agentReads(recs);
  return (c: Call) => {
    if (!isRecheck(c)) return usual(c);
    if (/This is turn 1 of/.test(c.prompt)) return { tool: 'read', docs: reads().map((n) => pathOf(recs, n)) };
    const [id] = [...c.prompt.matchAll(/^(f_\w+): /gm)].map((m) => m[1]);
    return { items: [{ id, result: 'ok' }] };
  };
}
/** a deal with a first pass behind it and `count` open findings citing `sources` */
async function roundDeal(
  recs: Record<string, ReturnType<typeof doc>[]>, more: Parameters<typeof setup>[2],
  count = 1, sources: object[] = SOURCES,
) {
  const s = setup(settled, recs, { checklist: () => LIST, ...more });
  await deal(s.repo);
  for (let i = 1; i <= count; i++) await finding(s.repo, `f_${i}`, `${TITLE} ${i}`, { sources });
  val(await s.ai.firstPass('d1'));
  return s;
}
const firstTurnsOf = (calls: Call[]) => calls.filter((c) => isRecheck(c) && /This is turn 1 of/.test(c.prompt));

describe('what a recheck reads, in order and across tries', () => {
  it('asks the agent again for a second response on the same finding, and reads its new answer', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    let reads = [CREDIT.name];
    const s = setup(() => ({}), recs, {
      shared: new Mem(), installId: 'pc', agent: agentThatReadsNow(recs, () => reads),
      hears: (c) => ({ affected: [`f_1 ${/^(q_\w+)/m.exec(c.prompt)![1]}`] }), verify: () => ({ stands: true }),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: [] });
    await question(s.repo, 'q_12', 12, 'First?', 'Yes.', { respondedBy: 'C', responded: '2026-11-10' });
    await s.ai.responses('d1');
    reads = [NOTICE.name];
    await question(s.repo, 'q_13', 13, 'Second?', 'Yes.', { respondedBy: 'C', responded: '2026-11-11' });
    await s.ai.responses('d1');
    expect(firstTurnsOf(s.agentCalls)).toHaveLength(2);
    expect(sentNames(s.verifyCalls[s.verifyCalls.length - 1])).toEqual([NOTICE.name]);
  });

  it('asks the agent again when a round is resumed after the service could not be reached', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    let down = false;
    const s = await roundDeal(recs, {
      agent: agentThatReadsNow(recs, () => [NOTICE.name]),
      verify: () => { if (down) throw unreachable(); return { stands: true }; },
    });
    recs.d1.push(arrival(30));
    down = true;
    await s.ai.firstPass('d1').catch(() => undefined);
    const tried = firstTurnsOf(s.agentCalls).length;
    down = false;
    val(await s.ai.firstPass('d1'));
    expect(firstTurnsOf(s.agentCalls).length).toBeGreaterThan(tried);
  });

  it('sends the finding’s own sources before what the agent read, whatever the call holds', async () => {
    const own = Array.from({ length: 11 }, (_, i) => doc(100 + i, `Cited ${i}.pdf`));
    const read = Array.from({ length: 20 }, (_, i) => doc(200 + i, `Read ${i}.pdf`));
    const recs = { d1: [CREDIT, ...own, ...read] };
    const sources = [CREDIT, ...own].map((r) => ({ doc: r.name, loc: 'p. 1', docId: r.docId }));
    const s = await roundDeal(recs, {
      width: 8, agent: agentThatReadsNow(recs, () => read.map((r) => r.name)), verify: () => ({ stands: true }),
    }, 1, sources);
    recs.d1.push(arrival(900));
    val(await s.ai.firstPass('d1'));
    const sent = sentNames(s.verifyCalls[0]);
    expect(sent).toHaveLength(8);
    expect(sent.every((name) => name === CREDIT.name || name.startsWith('Cited'))).toBe(true);
  });

  it('reports a finding that cites nothing as not rechecked, with nothing picked, when the agent reads nothing', async () => {
    const recs = { d1: [NOTICE, WORDY] };
    const shared = new Mem();
    const more = {
      shared, installId: 'pc', agent: agentThatReadsNow(recs, () => []), verify: () => ({ stands: false }),
    };
    const s = await roundDeal(recs, more, 1, []);
    recs.d1.push(arrival(30));
    expect(val(await s.ai.firstPass('d1')).marked).toEqual([]);
    expect(s.verifyCalls).toEqual([]);
    const looks = checkLines(shared).filter((l) => l.verified).map((l) => l.verified);
    // the standard look is written as "no answer", so the round counts the finding as unchecked
    expect(looks.some((l) => l.stage === 'standard' && l.findings[0].stands === null)).toBe(true);
  });

  it('runs the agent once for both looks of a round, even when the fast look gives no usable answer', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    let looks = 0;
    const s = await roundDeal(recs, {
      agent: agentThatReadsNow(recs, () => [NOTICE.name]),
      verify: () => (looks++ === 0 ? { stands: 'maybe' } : { stands: true }),
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(firstTurnsOf(s.agentCalls)).toHaveLength(1);
  });

  it('splits a finding’s own sources across calls when they exceed the width, and reads every one', async () => {
    const own = Array.from({ length: 5 }, (_, i) => doc(100 + i, `Cited ${i}.pdf`));
    const recs = { d1: [CREDIT, ...own] };
    const sources = own.map((r) => ({ doc: r.name, loc: 'p. 1', docId: r.docId }));
    const s = await roundDeal(recs, {
      width: 2, agent: agentThatReadsNow(recs, () => []), verify: () => ({ stands: true }),
    }, 1, sources);
    recs.d1.push(arrival(900));
    val(await s.ai.firstPass('d1'));
    const sent = s.verifyCalls.flatMap((c) => sentNames(c));
    expect(s.verifyCalls.every((c) => sentNames(c).length <= 2)).toBe(true);
    expect([...new Set(sent)].sort()).toEqual(own.map((r) => r.name).sort());
  });

  it('does not let the finding stand when any call over its sources says it does not', async () => {
    const own = Array.from({ length: 5 }, (_, i) => doc(100 + i, `Cited ${i}.pdf`));
    const recs = { d1: [CREDIT, ...own] };
    const sources = own.map((r) => ({ doc: r.name, loc: 'p. 1', docId: r.docId }));
    const s = await roundDeal(recs, {
      width: 2, agent: agentThatReadsNow(recs, () => []),
      verify: (c: Call) => ({ stands: !sentNames(c).includes('Cited 4.pdf') }),
    }, 1, sources);
    recs.d1.push(arrival(900));
    expect(val(await s.ai.firstPass('d1')).marked.length).toBeGreaterThan(0);
  });

  it('does not let the finding stand when a call’s documents could not be sent at all', async () => {
    const own = Array.from({ length: 4 }, (_, i) => doc(100 + i, `Cited ${i}.pdf`));
    const recs = { d1: [CREDIT, ...own] };
    const sources = own.map((r) => ({ doc: r.name, loc: 'p. 1', docId: r.docId }));
    const lost = new Set([own[0].docId, own[1].docId]);
    const shared = new Mem();
    const s = setup(settled, recs, {
      checklist: () => LIST, shared, installId: 'pc', width: 2,
      agent: agentThatReadsNow(recs, () => []), verify: () => ({ stands: true }),
      wanted: async (d, ids) => recs[d as 'd1'].filter((r) => ids.includes(r.docId) && !lost.has(r.docId))
        .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
      away: (_d, ids) => ids.filter((id) => lost.has(id)),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources });
    val(await s.ai.firstPass('d1'));
    recs.d1.push(arrival(900));
    val(await s.ai.firstPass('d1'));
    const looks = checkLines(shared).filter((l) => l.verified).flatMap((l) => l.verified.findings);
    expect(looks.length).toBeGreaterThan(0);
    expect(looks.some((l) => l.stands === true)).toBe(false);
  });
});

describe('agent-selected finding evidence beyond one handful', () => {
  const read = Array.from({ length: 10 }, (_, index) => doc(200 + index, `Selected agreement ${index}.pdf`));
  const wanted = [CREDIT, ...read].map((record) => record.name).sort();

  function readsAll(recs: Record<string, ReturnType<typeof doc>[]>) {
    const first = agentThatReadsNow(recs, () => read.slice(0, 8).map((record) => record.name));
    return (call: Call) => {
      if (/This is turn 2 of/.test(call.prompt)) {
        return { tool: 'read', docs: read.slice(8).map(roomPath) };
      }
      return first(call);
    };
  }

  it('verifies against all documents the agent opened', async () => {
    const recs = { d1: [CREDIT, ...read] };
    const s = await roundDeal(recs, {
      agent: readsAll(recs),
    });
    recs.d1.push(arrival(900));
    val(await s.ai.firstPass('d1'));
    expect(s.agentCalls.flatMap(sentNames)).toContain(read.at(-1)!.name);
    expect(s.verifyCalls.every((call) => sentNames(call).length <= 8)).toBe(true);
    expect([...new Set(s.verifyCalls.flatMap(sentNames))].sort()).toEqual(wanted);
  });
});
