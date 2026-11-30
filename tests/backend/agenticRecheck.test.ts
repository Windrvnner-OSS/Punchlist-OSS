// @vitest-environment node
// A finding's recheck and a reassessment read what the finding cites and what the check agent chooses to read;
// no document is picked for them by shared words (#1442).
import { describe, it, expect } from 'vitest';
import {
  setup, deal, finding, question, val, doc, agentReads, sentNames, Mem, type Call,
} from './reviewKit';
import { roomPath } from '../../src/backend/families';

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
    expect(s.pickCalls).toEqual([]);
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
    expect(s.pickCalls).toEqual([]);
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

  it('says there is nothing to reassess it against when it cites nothing and the agent reads nothing', async () => {
    const recs = { d1: [NOTICE, WORDY] };
    const s = setup(() => ({ body: ['x'], sources: [] }), recs, { library: [], agent: agentThatReads(recs, []) });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: [] });
    const r = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(r.ok).toBe(false);
    expect(s.calls).toEqual([]);
    expect(s.pickCalls).toEqual([]);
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
    expect(s.pickCalls).toEqual([]);
  });

  it('looks at nothing when the finding cites nothing and the agent reads nothing', async () => {
    const s = await heard([], () => ({ stands: false }), []);
    val(await s.ai.responses('d1'));
    expect(s.verifyCalls).toEqual([]);
    expect(s.pickCalls).toEqual([]);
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
