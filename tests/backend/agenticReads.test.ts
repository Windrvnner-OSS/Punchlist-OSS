// @vitest-environment node
// A draft reads what the check agent chooses to read, plus what it must have; no document is picked for it by
// shared words, by a shortlist, or by a fast-model pick.
import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import { setup, val, doc, deal, finding, agentFinds, recordsIn, sentNames, type Call } from './reviewKit';
import type { DocRecord } from '../../src/backend/documents';
import { roomPath } from '../../src/backend/roomPath';
import { fencedPattern } from './fence';
import { MemoryFailures } from '../adapters/failures';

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

  it('puts the question and what is still needed in one fence of the second search, never fenced twice', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const reply = (_c: Call, n: number) => (n === 1 ? { status: 'none', need: ['the waiver'] } : { status: 'none' });
    const s = setup(reply, recs, { agent: agentReading(recs, [[CREDIT.name], [NOTICE.name]]) });
    val(await draft(s));
    const second = s.agentCalls.filter(isFind).find((c) => c.prompt.includes('the waiver'))!;
    const blocks = second.prompt.match(/BEGIN DOCUMENT TEXT/g) ?? [];
    expect(blocks).toHaveLength(1);
    expect(second.prompt).toMatch(fencedPattern(`[\\s\\S]*the waiver[\\s\\S]*`));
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

describe('a memo summary reads what the agent chose', () => {
  it('asks the agent for the project and reads exactly its choice, never a word ranking', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const summary = { paragraphs: ['A solar project.', 'Its financing is a senior loan.'] };
    const s = setup(() => summary, recs, { agent: agentReading(recs, [[CREDIT.name]]) });
    await deal(s.repo);
    val(await s.ai.memo!('d1'));
    const finds = s.agentCalls.filter(isFind);
    expect(finds.length).toBeGreaterThan(0);
    expect(finds[0].prompt).toContain('What the transaction is, its parties, material figures, key terms and timing');
    expect(s.calls.map(sentNames)).toEqual([[CREDIT.name]]);
  });
});

describe('a draft whose agent chose more documents than one call holds', () => {
  it('reads the ones left over in the second round, so none it chose is dropped', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    const usual = agentFinds(recs, [[CREDIT], [CREDIT]]);
    // the first search opens one document a turn: the credit agreement, then the waiver letter
    let finds = 0;
    let turn = 0;
    const agent = (c: Call) => {
      if (/This is turn 1 of/.test(c.prompt)) {
        finds++;
        turn = 1;
        return usual(c);
      }
      turn++;
      return finds === 1 && turn === 2 ? { tool: 'read', docs: [roomPath(NOTICE)] } : usual(c);
    };
    const reply = (_c: Call, n: number) => (n === 1 ? { status: 'none', need: ['the waiver'] } : { status: 'none' });
    const s = setup(reply, recs, { width: 1, agent });
    val(await draft(s));
    expect(sentNames(s.calls[0])).toEqual([CREDIT.name]);
    expect(sentNames(s.calls[1])).toEqual([NOTICE.name]);
  });
});

describe('a second round whose search finds what the model said it needs', () => {
  it('reads that document before the ones the first search left over', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const usual = agentFinds(recs, [[CREDIT], [WORDY]]);
    let finds = 0;
    let turn = 0;
    const agent = (c: Call) => {
      if (/This is turn 1 of/.test(c.prompt)) {
        finds++;
        turn = 1;
        return usual(c);
      }
      turn++;
      return finds === 1 && turn === 2 ? { tool: 'read', docs: [roomPath(NOTICE)] } : usual(c);
    };
    const need = { status: 'none', need: ['the lock-up memo'] };
    const reply = (_c: Call, n: number) => (n === 1 ? need : { status: 'none' });
    const s = setup(reply, recs, { width: 1, agent });
    val(await draft(s));
    expect(sentNames(s.calls[1])).toEqual([WORDY.name]);
  });
});

describe('a memo risk whose finding already names a full call of documents', () => {
  it('reads them without asking the agent, so a broken agent changes nothing', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const broken = (c: Call) => {
      if (isFind(c) && c.prompt.includes('Lock-up differs')) throw new Error('the agent broke');
      return agentFinds(recs, [[CREDIT]])(c);
    };
    const reply = (c: Call) => (c.prompt.includes('Rate each')
      ? { ratings: [{ id: 'f_1', rating: 'High' }] }
      : { paragraphs: ['A solar project.'], body: ['The ratio is 1.25x. [^1]'], sources: [] });
    const s = setup(reply, recs, { width: 2, agent: broken });
    await deal(s.repo);
    const sources = [CREDIT, NOTICE].map((d) => ({ doc: d.name, loc: 'p. 1', docId: d.docId }));
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources, status: 'open' });
    const memo = await s.ai.memo!('d1');
    expectOk(memo);
    // the memo summary asks the agent for the project; the risk, whose documents fill the call, does not
    expect(s.agentCalls.filter(isFind).filter((c) => c.prompt.includes('Lock-up differs'))).toEqual([]);
    expect(s.calls.some((c) => sentNames(c).join() === [CREDIT.name, NOTICE.name].sort().join())).toBe(true);
  });
});

describe('a failed agent search is asked again before it shows', () => {
  it('succeeds when a retry works, and fails after the retries run out', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    let finds = 0;
    const flaky = (c: Call) => {
      if (isFind(c) && /This is turn 1 of/.test(c.prompt) && ++finds < 3) throw new Error('the agent broke');
      return agentFinds(recs, [[CREDIT]])(c);
    };
    const s = setup(() => ({ status: 'none' }), recs, { agent: flaky });
    expect(val(await draft(s))).toMatchObject({ status: 'none' });
    expect(sentNames(s.calls[0])).toEqual([CREDIT.name]);
    const dead = setup(() => ({ status: 'none' }), recs, { agent: () => { throw new Error('the agent broke'); } });
    expect((await draft(dead)).ok).toBe(false);
  });
});

describe('a memo summary whose agent cannot search', () => {
  it('fails, and is not written from the deal facts alone', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    const broken = (c: Call) => {
      if (isFind(c)) throw new Error('the agent broke');
      return agentFinds(recs, [[CREDIT]])(c);
    };
    const paragraphs = ['A solar project.', 'Financed by a senior loan.'];
    const s = setup(() => ({ paragraphs }), recs, { agent: broken });
    await deal(s.repo);
    expect((await s.ai.memo!('d1')).ok).toBe(false);
    expect(s.calls).toEqual([]);
  });
});

describe('a draft whose agent chose a document that cannot be opened here', () => {
  it('fails, and does not say the data room has nothing on it', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    // the agent reads the credit agreement, but its file is not on this PC
    const wanted = async () => [];
    const s = setup(() => ({ status: 'none' }), recs, { agent: agentFinds(recs, [[CREDIT]]), wanted });
    expect((await draft(s)).ok).toBe(false);
    expect(s.calls).toEqual([]);
  });
});

describe('a draft whose agent cannot search', () => {
  it('fails, and does not say the data room has nothing on it', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    const broken = (c: Call) => {
      if (isFind(c)) throw new Error('the agent broke');
      return agentFinds(recs, [[CREDIT]])(c);
    };
    const s = setup(() => ({ status: 'none' }), recs, { agent: broken });
    const result = await draft(s);
    expect(result.ok).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it('says none, with no call to the model, when the agent searched and read nothing', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    const nothing = (c: Call) => {
      if (!isFind(c)) return agentFinds(recs, [[CREDIT]])(c);
      const [id] = recordsIn(c.prompt).map((m) => m.tag);
      return { items: [{ id, result: 'gap' }] };
    };
    const s = setup(() => ({ status: 'none' }), recs, { agent: nothing });
    expect(val(await draft(s))).toMatchObject({ status: 'none' });
    expect(s.agentCalls.filter(isFind).length).toBeGreaterThan(0);
    expect(s.calls).toEqual([]);
  });

  it('keeps the first answer when only the second round\'s agent fails', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    let finds = 0;
    const flaky = (c: Call) => {
      if (isFind(c) && /This is turn 1 of/.test(c.prompt) && finds++ > 0) throw new Error('the agent broke');
      if (isFind(c) && finds > 1) throw new Error('the agent broke');
      return agentFinds(recs, [[CREDIT]])(c);
    };
    const reply = (_c: Call, n: number) => (n === 1 ? { status: 'none', need: ['the waiver'] } : { status: 'none' });
    const s = setup(reply, recs, { agent: flaky });
    expect(val(await draft(s))).toMatchObject({ status: 'none' });
    expect(s.calls.length).toBe(1);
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

describe('a memo whose risk grouping fails for a reason that is not an outage', () => {
  it('goes on without the groups and keeps what the service said in the failure log', async () => {
    const recs = { d1: [CREDIT, NOTICE] };
    const failures = new MemoryFailures();
    const reply = (c: Call) => {
      if (c.prompt.includes('Group them into the deal')) throw new Error('HTTP 400: grouping refused');
      return c.prompt.includes('Rate each')
        ? { ratings: [{ id: 'f_1', rating: 'High' }] } : { paragraphs: ['A solar project.'] };
    };
    const s = setup(reply, recs, { agent: agentFinds(recs, [[CREDIT]]), failures });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up differs', { status: 'open' });
    await finding(s.repo, 'f_2', 'Cure period differs', { status: 'open' });
    expectOk(await s.ai.memo!('d1'));
    // the test's rating replies also name an id they were not given, which the log keeps as rejected replies
    expect(failures.lines.filter((line) => line.what === 'summary groups')).toEqual([expect.objectContaining({
      what: 'summary groups', id: 'd1', cause: expect.stringContaining('HTTP 400: grouping refused'),
    })]);
  });
});
