// @vitest-environment node
// Advisor reports are one of the first places to look and a document an advisor reviewed is not a gap when it is
// missing: every call that reads documents carries one rule for it (RULES in ai.ts), and the issue sweep keeps its own
// text so it still raises an advisor's "not provided" points.
import { StandInService } from '../../src/backend/service';
import { describe, it, expect } from 'vitest';
import { setup, doc, val, deal, finding, itemsIn, Mem, OK, ask, isAgentAsk, type Call } from './reviewKit';

const FIRST = 'one of the first places to look';
const NOT_GAP = 'do not call that document missing or raise a gap or finding only because it is not there';
const NEED = 'name that document in "need" if seeing it would settle the point';
/** a document the agent's search finds for a question about "report" and "lease" */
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
  expect(system).toContain(NEED);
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

  it('a Q&A draft carries it', async () => {
    const s = setup(() => ({ text: 'ok', sources: [] }), { d1: ROOM });
    await deal(s.repo);
    await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the lock-up ratio?' });
    expect(s.calls.length).toBeGreaterThan(0);
    for (const c of s.calls) hasRule(c.system);
    // the agent that chooses the draft's documents carries it too
    expect(s.agentCalls.length).toBeGreaterThan(0);
    for (const c of s.agentCalls) hasRule(c.system);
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
    expect(agents.length).toBeGreaterThan(0);
    for (const c of agents) hasRule(c.system);
  });
});

describe('the re-checks and the memo carry it too', () => {
  it('a re-check of a closed finding against the documents carries it', async () => {
    const s = setup(allOk, { d1: ROOM }, { shared: new Mem(), installId: 'pc', checklist });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await finding(s.repo, 'f_1', 'Margin differs', { status: 'closed', sources: [] });
    val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(s.verifyCalls.length).toBeGreaterThan(0);
    for (const c of s.verifyCalls) hasRule(c.system);
  });

  it('the memo summary, read from the documents, carries it', async () => {
    const s = setup(() => ({ paragraphs: ['A solar project.'], sources: [] }), { d1: ROOM });
    await deal(s.repo);
    val(await s.ai.memo!('d1'));
    const reads = s.calls.filter((c) => c.files.length > 0);
    expect(reads.length).toBeGreaterThan(0);
    for (const c of reads) hasRule(c.system);
    expect(s.agentCalls.length).toBeGreaterThan(0);
    for (const c of s.agentCalls) hasRule(c.system);
  });
});

it('uses the ordinary script for untagged requests that quote report instructions', async () => {
  const service = new StandInService(() => 'ordinary reply');
  service.reports = () => 'report fixture';
  const prompt = 'Explain the phrase "reports by a third-party advisor".';
  await expect(service.complete({ model: 'fast', prompt })).resolves.toBe('ordinary reply');
});

it('returns the empty report reply for a tagged request without a report fixture', async () => {
  const service = new StandInService(() => 'ordinary reply');
  const input = { model: 'fast', prompt: 'Classify these file paths.', operation: 'advisor-report' } as const;
  await expect(service.complete(input)).resolves.toBe('{"reports": [], "unsure": []}');
});
