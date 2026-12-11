import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { MemoryFailures } from '../adapters/failures';
import { ask, deal, FA, OTHER, searchFor, searching, setup, SIDE, val, type Call, quoted } from './aiKit';
import { describe, it, expect, vi } from 'vitest';
import { qid, agentFinds, expectAskedAgainNaming } from './reviewKit';
import {
  citeAll,
  draftOf,
  question,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

describe('documents by their permanent id (#1162)', () => {
  it('a reply citing a docId and a page resolves to that document', async () => {
    const s = setup(
      () => ({
        status: 'found',
        text: 'It is 1.25x. [^1]',
        sources: [quoted({ doc: FA.docId, page: 3 })],
      }),
      { d1: [FA] },
    );
    const r = val(await draftOf(s, 'What is the lock-up ratio?'));
    expect(r.sources).toEqual([quoted({ doc: 'Credit Agreement.pdf', loc: 'p. 3', docId: FA.docId })]);
  });

  it.each([
    ['an id it was not given', SIDE.docId],
    ['its own id upper-cased', FA.docId.toUpperCase()],
    ['a bare file name', 'Credit Agreement.pdf'],
  ])('a reply citing %s is asked again, and the next reply is taken', async (_label, wrong) => {
    const cite = (n: number) => [quoted({ doc: n === 1 ? wrong : FA.docId, page: 3 })];
    const s = setup(
      (_c, n) => ({ status: 'found', text: 'It is 1.25x. [^1]', sources: cite(n) }),
      { d1: [FA, SIDE] },
      { agent: agentFinds({ d1: [FA, SIDE] }, [[FA]]) },
    );
    const r = val(await draftOf(s, 'What is the lock-up ratio?'));
    expect(s.calls.length).toBe(2);
    expectAskedAgainNaming(s.calls[0].prompt, s.calls[1].prompt, wrong);
    expect(r.sources.map((x) => x.docId)).toEqual([FA.docId]);
  });

  it('a page of the chat\u2019s document search may repeat an id its own prompt carries (#1665)', async () => {
    const revenue = qid(3);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    const turn = (_c: Call, n: number) => {
      if (n === 1) return searchFor('revenue move', 'qa');
      return n === 2 ? searchFor(`lock-up ratio ${revenue}`) : { text: 'Done.', sources: [] };
    };
    const page = () => ({ text: `It answers ${revenue}. [^1]`, sources: [quoted({ doc: FA.docId, page: 3 })] });
    const s = setup(page, { d1: [FA] }, { turn });
    await deal(s.repo);
    val(await question(s.repo, revenue, fell));
    val(await s.ai.answer(ask('How did revenue move?')));
    expect(s.calls.filter((c) => c.prompt.includes('Documents:')).length).toBe(1);
  });

  it('a chat document-search page naming a record id it was not given is asked again (#1665)', async () => {
    const finding = 'f_01HZX3K9Q4V7M2B5N8C1D6E0FG';
    const cite = (c: Call) => [{ doc: FA.docId, page: 3, quote: c.prompt.slice(0, 1) }];
    const said = (n: number) => (n === 1 ? `See ${finding}. [^1]` : 'It is 1.25x. [^1]');
    const reply = (c: Call, n: number) => ({ text: said(n), sources: cite(c) });
    const s = searching(reply, 'lock-up ratio', { d1: [FA] });
    val(await s.ai.answer(ask('What is the lock-up ratio?')));
    const reads = s.calls.filter((c) => c.prompt.includes('Documents:'));
    expect(reads.length).toBe(2);
    expectAskedAgainNaming(reads[0].prompt, reads[1].prompt, finding);
  });

  it('keeps the reply, the ids it named and the model of every reply it asked again about (#1665)', async () => {
    const finding = 'f_01HZX3K9Q4V7M2B5N8C1D6E0FG';
    const cite = (c: Call) => [{ doc: FA.docId, page: 3, quote: c.prompt.slice(0, 1) }];
    const said = (n: number) => (n === 1 ? `See ${finding}. [^1]` : 'It is 1.25x. [^1]');
    const reply = (c: Call, n: number) => ({ text: said(n), sources: cite(c) });
    const failures = new MemoryFailures();
    const s = searching(reply, 'lock-up ratio', { d1: [FA] }, { failures });
    val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect(failures.lines).toEqual([
      expect.objectContaining({
        what: 'rejected reply',
        reply: expect.stringContaining(finding),
        cause: expect.stringContaining(finding),
      }),
    ]);
    expect(failures.lines[0].cause).toMatch(/^\S+ \(.+\): The reply could not be used\./);
  });

  it('keeps each refused reply once when every try is refused, whatever the retries', async () => {
    const finding = 'f_01HZX3K9Q4V7M2B5N8C1D6E0FG';
    const cite = (c: Call) => [{ doc: FA.docId, page: 3, quote: c.prompt.slice(0, 1) }];
    const reply = (c: Call) => ({ text: `See ${finding}. [^1]`, sources: cite(c) });
    const failures = new MemoryFailures();
    const s = searching(reply, 'lock-up ratio', { d1: [FA] }, { failures });
    await s.ai.answer(ask('What is the lock-up ratio?'));
    // each call is tried 3 times (the first and `limits.aiRetries` = 2 more): one line each, none for the throw
    const tries = (id: string) => failures.lines.filter((line) => line.id === id && line.reply?.includes(finding));
    expect(tries('search')).toHaveLength(3);
    expect(tries('answer')).toHaveLength(3);
    expect(failures.lines).toHaveLength(6);
  });

  it('keeps a refusal in a kept conversation, which is not asked again there, with its model', async () => {
    const failures = new MemoryFailures();
    const cite = (n: number) => [quoted({ doc: n === 1 ? 'Credit Agreement.pdf' : FA.docId, page: 3 })];
    const turn = (_c: Call, n: number) =>
      n === 1 ? searchFor('lock-up ratio') : { text: 'It is 1.25x. [^1]', sources: cite(n - 1) };
    const s = setup(citeAll, { d1: [FA] }, { turn, failures });
    val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect(failures.lines).toEqual([
      expect.objectContaining({
        what: expect.stringMatching(/^rejected reply/),
        reply: expect.stringContaining('Credit Agreement.pdf'),
        cause: expect.stringMatching(/ \(.+\): The reply/),
      }),
    ]);
  });

  it('a chat answer citing a document by its bare file name is asked again, and the next reply is taken', async () => {
    const cite = (n: number) => [quoted({ doc: n === 1 ? 'Credit Agreement.pdf' : FA.docId, page: 3 })];
    const s = setup(
      citeAll,
      { d1: [FA] },
      {
        turn: (_c, n) =>
          n === 1 ? searchFor('lock-up ratio') : { text: 'It is 1.25x. [^1]', sources: cite(n - 1) },
      },
    );
    const r = val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect(s.turns.length).toBe(3);
    expectAskedAgainNaming(s.turns[1].prompt, s.turns[2].prompt, 'Credit Agreement.pdf');
    expect(r.sources.map((x) => x.docId)).toEqual([FA.docId]);
  });

  it('a later question of a kept conversation may cite a document an earlier one opened, by the same id', async () => {
    const turn = (c: Call, n: number) =>
      n === 1
        ? searchFor('side letter step-in')
        : c.prompt.includes('Question: And the tenor?')
          ? { text: 'The side letter says so. [^1]', sources: [quoted({ doc: SIDE.docId, page: 2 })] }
          : { text: 'Step-in is allowed. [^absent]', sources: [] };
    const s = setup(citeAll, undefined, { talks: true, turn });
    const one = val(await s.ai.answer(ask('What does the side letter say about step-in?')));
    expect(one.thread!.opened).toContainEqual({ dealId: 'd1', docId: SIDE.docId, listed: true });
    expect(s.turns[1].prompt).toContain(`${SIDE.docId} p. 1`);
    const later = { history: [{ role: 'me' as const, text: 'Step-in?' }], thread: one.thread };
    const two = val(await s.ai.answer(ask('And the tenor?', later)));
    expect(two.sources.map((x) => x.docId)).toEqual([SIDE.docId]);
    expect(two.thread!.opened.slice(0, one.thread!.opened.length)).toEqual(one.thread!.opened);
  });

  it('on Home a document keeps the id it was first shown by when a second deal joins the conversation', async () => {
    const id = `d1/${SIDE.docId}`;
    const turn = (c: Call, n: number) =>
      n === 1
        ? searchFor('side letter step-in')
        : c.prompt.includes('Question: And the tenor?')
          ? { text: 'The side letter says so. [^1]', sources: [quoted({ doc: id, page: 2 })] }
          : { text: 'Step-in is allowed. [^absent]', sources: [] };
    const s = setup(citeAll, undefined, { talks: true, turn });
    const home = (message: string, dealIds: string[], extra: object = {}) =>
      ask(message, { dealId: undefined, dealIds, ...extra });
    const one = val(await s.ai.answer(home('What does the side letter say about step-in?', ['d1'])));
    expect(s.turns[1].prompt).toContain(`${id} p. 1`);
    const later = { history: [{ role: 'me' as const, text: 'Step-in?' }], thread: one.thread };
    const two = val(await s.ai.answer(home('And the tenor?', ['d1', 'd2'], later)));
    expect(two.sources.map((x) => x.docId)).toEqual([SIDE.docId]);
  });

  it('a chat reply citing a document it never opened is asked again', async () => {
    const turn = (_c: Call, n: number) =>
      n === 1
        ? searchFor('lock-up ratio')
        : {
            text: 'It is 1.25x. [^1]',
            sources: [quoted({ doc: n === 2 ? OTHER.docId : FA.docId, page: 2 })],
          };
    const s = setup(citeAll, undefined, { turn });
    const r = val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect(s.turns).toHaveLength(3);
    expect(r.sources.map((x) => x.docId)).toEqual([FA.docId]);
  });

  it('a quoted "D2 road" or "R1.2 billion" passes through as written', async () => {
    const said = 'The D2 road is paid for out of the R1.2 billion facility. [^1]';
    const s = setup(
      () => ({ status: 'found', text: said, sources: [{ doc: FA.docId, page: 3, quote: 'the D2 road' }] }),
      { d1: [FA] },
    );
    const r = val(await draftOf(s, 'Who pays for the road under the credit agreement?'));
    expect(r.text).toBe(said);
    expect(r.sources[0].quote).toBe('the D2 road');
  });
});
