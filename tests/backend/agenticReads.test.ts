// @vitest-environment node
// A draft reads what the check agent chooses to read, plus what it must have; no document is picked for it by
// shared words, by a shortlist, or by a fast-model pick.
import { describe, it, expect } from 'vitest';
import { setup, val, doc, agentFinds, sentNames, type Call } from './reviewKit';
import type { DocRecord } from '../../src/backend/documents';

const CREDIT = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });
const NOTICE = doc(2, 'Waiver letter.pdf', { summary: 'Letter about a waiver.' });
/** shares the words of the question below, and the agent never opens it */
const WORDY = doc(3, 'Lock-up ratio agreed memo.pdf', {
  summary: 'Which lock-up ratio was agreed.', keywords: ['lock-up'],
});
const QUESTION = 'Which lock-up ratio was agreed?';
const isFind = (c: Call) => c.prompt.includes('Find the documents that answer the request below');

const recordsNamed = (recs: Record<string, DocRecord[]>, names: string[][]) =>
  names.map((turn) => turn.map((name) => Object.values(recs).flat().find((r) => r.name === name)!));
/** `agentFinds` with the documents named */
const agentReading = (recs: Record<string, DocRecord[]>, turns: string[][]) =>
  agentFinds(recs, recordsNamed(recs, turns));

const draft = (s: ReturnType<typeof setup>) => s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: QUESTION });

describe('a draft picks nothing by shared words', () => {
  it('sends the documents the agent chose, and never one that only shares words', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const s = setup(() => ({ status: 'none' }), recs, { agent: agentReading(recs, [[NOTICE.name]]) });
    val(await draft(s));
    expect(s.agentCalls.filter(isFind).length).toBeGreaterThan(0);
    expect(sentNames(s.calls[0])).toEqual([NOTICE.name]);
  });

  it('reads a document that shares no word with the question when the agent names it', async () => {
    const odd = doc(4, 'Annex Z.pdf', { summary: 'Unrelated title.' });
    const recs = { d1: [CREDIT, odd] };
    const s = setup(() => ({ status: 'none' }), recs, { agent: agentReading(recs, [[odd.name]]) });
    val(await draft(s));
    expect(sentNames(s.calls[0])).toEqual([odd.name]);
  });

  it('asks the agent again for what the first answer says it still needs, never by words', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const reply = (_c: Call, n: number) => (n === 1 ? { status: 'none', need: ['the waiver'] } : { status: 'none' });
    const s = setup(reply, recs, { agent: agentReading(recs, [[CREDIT.name], [NOTICE.name]]) });
    val(await draft(s));
    expect(s.agentCalls.filter(isFind).some((c) => c.prompt.includes('the waiver'))).toBe(true);
    expect(sentNames(s.calls[1])).toContain(NOTICE.name);
    expect(sentNames(s.calls[1])).not.toContain(WORDY.name);
  });

  it('in a room of 3,000 files that all share the question\'s words, sends exactly what the agent chose', async () => {
    const many = Array.from({ length: 3000 }, (_, i) => doc(100 + i, `Lock-up ratio agreed ${i}.pdf`, {
      summary: 'Which lock-up ratio was agreed.', keywords: ['lock-up'],
    }));
    const recs = { d1: [...many, NOTICE] };
    const s = setup(() => ({ status: 'none' }), recs, { agent: agentReading(recs, [[many[2999].name, NOTICE.name]]) });
    val(await draft(s));
    expect(sentNames(s.calls[0])).toEqual([many[2999].name, NOTICE.name].sort());
  });
});

describe('the agent is told to use the latest version', () => {
  it('says so in the system prompt of every turn and in the find request', async () => {
    const recs = { d1: [CREDIT] };
    const s = setup(() => ({ status: 'none' }), recs, { agent: agentReading(recs, [[CREDIT.name]]) });
    val(await draft(s));
    const rule = 'Use the latest version of a document unless asked for an older one.';
    expect(s.agentCalls.length).toBeGreaterThan(0);
    for (const c of s.agentCalls) expect(c.system).toContain(rule);
  });
});
