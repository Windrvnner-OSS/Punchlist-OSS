// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { Checklist } from '../../src/backend/ai';
import { roomPath } from '../../src/backend/roomPath';
import { noted } from '../../src/ports/errorNotes';
import {
  setup, deal, finding, val, doc, itemsIn, affectsShown, agentReads, sentNames, OK, type Call,
} from './reviewKit';

const LIST: Checklist = {
  broad: Array.from({ length: 12 }, (_, i) => ({
    id: `i${i + 1}`, text: `Point ${i + 1} of the finance documents is in order`,
  })),
  product: [],
  sector: [],
};
const CREDIT = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });
const TERMS = doc(2, 'Term sheet.pdf', { summary: 'Signed term sheet.', keywords: ['margin'] });
/** documents that arrive later and share no word with the finding or the checklist */
const arrival = (n: number) => doc(n, `Offtake notice ${n}.pdf`, { summary: `Notice number ${n} about the offtake.` });
const settled = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const isRecheck = (c: Call) => c.prompt.includes('was raised on the deal earlier');

/** a stand-in agent: for a finding's recheck it reads `read`, then answers; for everything else, as usual */
function recheckAgent(recs: Parameters<typeof agentReads>[0], read: (c: Call) => string[]) {
  const usual = agentReads(recs);
  return (c: Call) => {
    if (!isRecheck(c)) return usual(c);
    if (/This is turn 1 of/.test(c.prompt)) {
      const rooms = Object.values(recs).flat();
      return { tool: 'read', docs: read(c).map((name) => roomPath(rooms.find((r) => r.name === name)!)) };
    }
    const [id] = [...c.prompt.matchAll(/^(f_\w+): /gm)].map((m) => m[1]);
    return { items: [{ id, result: 'ok' }] };
  };
}

/** a deal with a first pass behind it and `count` open findings, each citing the credit agreement */
async function dealWithFindings(more: Parameters<typeof setup>[2] = {}, count = 1, read: string[] = []) {
  const recs = { d1: [CREDIT, TERMS] };
  const s = setup(settled, recs, { checklist: () => LIST, agent: recheckAgent(recs, () => read), ...more });
  await deal(s.repo);
  for (let i = 1; i <= count; i++) {
    const sources = [{ doc: CREDIT.name, loc: 'p. 14', docId: CREDIT.docId }];
    await finding(s.repo, `f_${i}`, `Lock-up differs ${i}`, { sources });
  }
  val(await s.ai.firstPass('d1'));
  return { s, recs };
}

describe('rechecking findings when documents arrive (#1442)', () => {
  it('rechecks a finding the model could not place on what the agent reads, with no word in common', async () => {
    const { s, recs } = await dealWithFindings({ verify: () => ({ stands: true }) }, 1, ['Offtake notice 33.pdf']);
    recs.d1.push(arrival(30), arrival(31), arrival(32), arrival(33));
    val(await s.ai.firstPass('d1'));
    expect(s.verifyCalls.length).toBeGreaterThan(0);
    expect(sentNames(s.verifyCalls[0])).toContain('Offtake notice 33.pdf');
    expect(sentNames(s.verifyCalls[0])).toContain('Credit Agreement.pdf');
  });

  it('rechecks a finding named with no arrival on what the agent reads, and marks it for a person', async () => {
    const { s, recs } = await dealWithFindings({
      affects: (c) => ({ affected: [affectsShown(c).findings[0]] }),
      verify: (c) => ({ stands: !sentNames(c).includes('Offtake notice 33.pdf') }),
    }, 1, ['Offtake notice 33.pdf']);
    recs.d1.push(arrival(30), arrival(31), arrival(32), arrival(33));
    expect(val(await s.ai.firstPass('d1')).marked).toEqual(['f_1']);
    const stored = val(await s.repo.get('finding', 'f_1'))!.envelope.data as { updatedWhy?: string };
    expect(stored.updatedWhy).toBe('Check of everything');
  });

  it('revisits a settled item the model could not place, whatever words it shares', async () => {
    const { s, recs } = await dealWithFindings();
    const before = s.agentCalls.length;
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.agentCalls.length).toBeGreaterThan(before);
  });

  it('rechecks on the finding’s own sources when the agent finds nothing usable', async () => {
    const { s, recs } = await dealWithFindings({
      agent: (c) => (isRecheck(c) ? 'no idea' : agentReads({ d1: [CREDIT, TERMS] })(c)),
    });
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.verifyCalls.length).toBeGreaterThan(0);
    expect(sentNames(s.verifyCalls[0])).toContain('Credit Agreement.pdf');
  });

  it('rechecks every finding at deal scale: 100 findings, none dropped', async () => {
    const { s, recs } = await dealWithFindings({ verify: () => ({ stands: true }) }, 100, ['Offtake notice 30.pdf']);
    recs.d1.push(arrival(30));
    val(await s.ai.firstPass('d1'));
    expect(s.verifyCalls).toHaveLength(100);
  });

  it('asks the agent again when the service was down at the first try', async () => {
    let down = true;
    const unreachable = () => Object.assign(new Error('The service could not be reached'), { code: 'unreachable' });
    const { s, recs } = await dealWithFindings({
      agent: (c) => {
        if (isRecheck(c) && down) throw unreachable();
        return recheckAgent({ d1: [CREDIT, TERMS] }, () => [])(c);
      },
      verify: () => ({ stands: true }),
    });
    recs.d1.push(arrival(30));
    await s.ai.firstPass('d1').catch((error) => noted(error, 'a failure this test lets happen'));
    down = false;
    val(await s.ai.firstPass('d1'));
    expect(s.verifyCalls.length).toBeGreaterThan(0);
  });
});
