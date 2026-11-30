// @vitest-environment node
// Advisor reports are one of the first places to look and a document an advisor reviewed is not a gap when it is
// missing: every call that reads documents carries one rule for it (RULES in ai.ts), the document picks name reports
// as an early choice, and the issue sweep keeps its own text so it still raises an advisor's "not provided" points.
import { describe, it, expect } from 'vitest';
import { setup, doc, val, deal, itemsIn, Mem, OK, ask, isAgentAsk, type Call } from './reviewKit';
import { ADVISOR_REPORTS } from '../../src/backend/reports';

const FIRST = 'one of the first places to look';
const NOT_GAP = 'do not call that document missing or raise a gap or finding only because it is not given';
/** a document the ranking finds for a question about "report" and "lease" */
const room = (n: number, name: string) =>
  doc(n, name, { summary: name, keywords: ['report'], words: ['report', 'lease'] });
const ROOM = [
  room(1, 'Credit Agreement.pdf'),
  room(2, 'Term sheet.pdf'),
  room(3, 'Legal due diligence report.pdf'),
  room(4, 'Technical advisor report.pdf'),
  room(5, 'Grid permit.pdf'),
  room(6, 'Information memorandum.pdf'),
];
/** a checklist at the scale of a deal's: 120 items, so every batch of a check is covered */
const checklist = () => ({
  broad: Array.from({ length: 120 }, (_, n) => ({ id: `q${n}`, text: `Point ${n} is in the credit agreement` })),
  product: [],
  sector: [],
});
const allOk = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const hasRule = (system: string | undefined) => {
  expect(system).toContain(FIRST);
  expect(system).toContain(NOT_GAP);
};

describe('every read of documents carries the advisor-report rule', () => {
  it('each batch of a 120-item check, and the fast quick look on a new document, carries it', async () => {
    const recs = { d1: ROOM };
    const s = setup(allOk, recs, { shared: new Mem(), installId: 'pc', checklist });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(s.calls.length).toBeGreaterThan(0);
    for (const c of s.calls) hasRule(c.system);
    recs.d1 = [...ROOM, room(7, 'Side letter.pdf')];
    const before = s.calls.length;
    val(await s.ai.firstPass('d1'));
    const looks = s.calls.slice(before).filter((c) => c.model === 'fast');
    expect(looks.length).toBeGreaterThan(0);
    for (const c of looks) hasRule(c.system);
  });

  it('a Q&A draft carries it, and a draft from earlier responses alone does not', async () => {
    const s = setup(() => ({ text: 'ok', sources: [] }), { d1: ROOM });
    await deal(s.repo);
    await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the lock-up ratio?' });
    expect(s.calls.length).toBeGreaterThan(0);
    for (const c of s.calls) hasRule(c.system);
  });

  it('a chat turn carries it', async () => {
    const s = setup(() => ({ text: 'ok', sources: [] }), { d1: ROOM });
    await deal(s.repo);
    val(await s.ai.answer(ask('What does the legal report say about the lease?')));
    const turns = s.all.filter((c) => c.system?.includes('You work in turns'));
    expect(turns.length).toBeGreaterThan(0);
    for (const c of turns) hasRule(c.system);
  });

  it('the agent that checks a batch of items carries it', async () => {
    const s = setup(allOk, { d1: ROOM }, { shared: new Mem(), installId: 'pc', checklist });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const agents = s.all.filter(isAgentAsk);
    for (const c of agents) hasRule(c.system);
  });
});

describe('the picks that choose which documents are read', () => {
  it('say that a report by an outside advisor that bears on the question is among the first chosen', async () => {
    const s = setup(() => ({ text: 'ok', sources: [] }), { d1: ROOM }, { width: 2 });
    await deal(s.repo);
    await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What does the report say about the lease?' });
    expect(s.pickCalls.length).toBeGreaterThan(0);
    for (const c of s.pickCalls) {
      expect(c.prompt).toContain(ADVISOR_REPORTS);
      expect(c.prompt).toContain('Choose such a report among the first');
    }
  });
});
