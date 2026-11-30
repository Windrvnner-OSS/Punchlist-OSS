// @vitest-environment node
// A draft finds earlier responses with a model that searches the deal's Q&A log with its own query (#1571): what it
// is shown, what it may name, and what happens when the search cannot be completed. At the scale of a real log.
import { describe, it, expect } from 'vitest';
import { setup, earlierFinds, doc, val, deal, qid, type Call } from './reviewKit';
import type { Repository } from '../../src/ports';
import { control } from '../../src/control';
import { cutOff } from '../../src/backend/limits';

const FA = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });
const NEW = 'Please confirm which lock-up ratio applies from financial close.';
const isDraft = (c: Call) => c.prompt.includes('Draft a response to this question');
/** the ids of the questions a call's prompt lists as Q&A rows */
const rowsIn = (c: Call) => [...c.prompt.matchAll(/^(q_\w+)[^\n]*\nQuestion: /gm)].map((m) => m[1]);
type Row = { n: number; text: string; response: string; status: string };

async function questions(repo: Repository, rows: Row[], extra: Record<number, object> = {}) {
  const writes = rows.map((r) => {
    const data = { id: qid(r.n), dealId: 'd1', askedBy: 'Lender B', ...r, ...(extra[r.n] ?? {}) };
    return { kind: 'question' as const, id: qid(r.n), data, expectedRev: null };
  });
  const add = writes.map((w) => ({ kind: 'question' as const, id: w.id }));
  val(await repo.transaction({ writes, index: { dealId: 'd1', add } }));
}
const answered = (n: number, text: string, response = `Response ${n}.`): Row =>
  ({ n, text, response, status: 'answered' });
/** a log of `count` answered questions about other topics, as a deal's log builds up */
const filler = (count: number) => Array.from({ length: count }, (_, k) =>
  answered(1000 + k, `Please confirm the interconnection timetable, item ${k}.`));
const draftOf = (s: ReturnType<typeof setup>) => s.ai.draft({ dealId: 'd1', questionId: 'q_new', questionText: NEW });

describe('a draft asks a model to search the Q&A log for earlier responses', () => {
  it('searches with the words the model chose, among 2,500 questions, and names only what it picks', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] },
      { earlier: earlierFinds('lock-up ratio', /lock-up ratio/) });
    await deal(s.repo);
    const lockups = Array.from({ length: 120 }, (_, k) => answered(k + 1, `Which lock-up ratio applies, case ${k}?`));
    await questions(s.repo, [...lockups, ...filler(2400)]);
    const t0 = performance.now();
    val(await draftOf(s));
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(s.earlierCalls.length).toBe(2);
    expect(s.earlierCalls[0].prompt).toContain(`The question: ${NEW}`);
    expect(rowsIn(s.earlierCalls[1]).length).toBe(25);   // one page of the search, as the chat's search gives it
    const shown = [...s.calls.find(isDraft)!.prompt.matchAll(/^(q_\w+)(?:, submitted by [^:]+)?:/gm)].map((m) => m[1]);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((id) => lockups.some((q) => qid(q.n) === id))).toBe(true);
  });

  it('is shown only questions marked Answered or Closed that have a response, never the question itself', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] },
      { earlier: earlierFinds('lock-up ratio', /lock-up ratio/) });
    await deal(s.repo);
    await questions(s.repo, [
      answered(1, 'Which lock-up ratio applies?'),
      { n: 2, text: 'Which lock-up ratio applies, still open?', response: '', status: 'open' },
      { n: 3, text: 'Which lock-up ratio applies, typed only?', response: 'A typed response.', status: 'open' },
      { n: 4, text: 'Which lock-up ratio applies, closed?', response: 'Closed with this.', status: 'closed' },
      answered(5, NEW, 'The question itself.'),
    ]);
    const asked = val(await s.ai.draft({ dealId: 'd1', questionId: qid(5), questionText: NEW }));
    expect(asked.status).toBe('none');
    expect(rowsIn(s.earlierCalls[1]).sort()).toEqual([qid(1), qid(4)]);
  });

  it('makes no call when there is no question to search', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] });
    await deal(s.repo);
    await questions(s.repo, [{ n: 1, text: 'Which lock-up ratio applies?', response: '', status: 'open' }]);
    expect(val(await draftOf(s)).status).toBe('none');
    expect(s.earlierCalls.length).toBe(0);
  });

  it('fails the draft when the model names a question it was not shown, instead of drafting without earlier responses',
    async () => {
      const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] },
        { earlier: (c) => (c.prompt.includes('You searched Q&A')
          ? { earlier: [qid(99)] } : { tool: 'search', query: 'lock-up' }) });
      await deal(s.repo);
      await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
      const r = await draftOf(s);
      expect(r.ok).toBe(false);
      expect(s.calls.filter(isDraft).length).toBe(0);
    });

  it('fails the draft when the model keeps searching until its turns run out', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, {
      earlier: (_c, n) => ({ tool: 'search', query: `lock-up ${n}` }), turns: 3,
    });
    await deal(s.repo);
    await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
    const r = await draftOf(s);
    expect(r.ok).toBe(false);
    expect(s.earlierCalls.length).toBe(3);
  });

  it('drafts as before from the documents when the model searched and names no earlier response', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, {
      earlier: (c) => (c.prompt.includes('You searched Q&A') ? { earlier: [] } : { tool: 'search', query: 'lock-up' }),
    });
    await deal(s.repo);
    await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
    expect(val(await draftOf(s)).status).toBe('none');
    expect(s.calls.filter(isDraft).length).toBe(1);
  });

  it('fails the draft when the model answers without having searched the Q&A log', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, { earlier: () => ({ earlier: [] }) });
    await deal(s.repo);
    await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
    expect((await draftOf(s)).ok).toBe(false);
    expect(s.calls.filter(isDraft).length).toBe(0);
  });

  it('takes {"tool": "answer", …} as an answer, as the inline way of calling tools writes it', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, {
      earlier: (c) => (c.prompt.includes('You searched Q&A')
        ? { tool: 'answer', earlier: rowsIn(c) } : { tool: 'search', query: 'lock-up' }),
    });
    await deal(s.repo);
    await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
    val(await draftOf(s));
    expect(s.earlierCalls.length).toBe(2);
    expect(s.calls.find(isDraft)!.prompt).toContain(`${qid(1)}`);
  });

  describe('a call that fails is asked again quietly before the draft fails (decisions: Retries)', () => {
    const search = (c: Call) => (c.prompt.includes('You searched Q&A')
      ? { earlier: rowsIn(c) } : { tool: 'search', query: 'lock-up' });
    const failing = (failures: Set<number>) => (c: Call, n: number) => {
      if (failures.has(n)) throw new Error('the service failed');
      return search(c);
    };
    const drafted = async (earlier: (c: Call, n: number) => unknown) => {
      const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, { earlier });
      await deal(s.repo);
      await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
      return { s, r: await draftOf(s) };
    };

    it('the first turn, which begins the conversation, and a later turn in it, are each asked again', async () => {
      for (const failed of [1, 2]) {
        const { s, r } = await drafted(failing(new Set([failed])));
        expect(r.ok).toBe(true);
        expect(s.earlierCalls.length).toBeGreaterThan(2);
        expect(s.calls.find(isDraft)!.prompt).toContain(qid(1));
      }
    });

    it('fails the draft only once every try has failed, after the retries the app allows', async () => {
      const { s, r } = await drafted(() => { throw new Error('the service failed'); });
      expect(r.ok).toBe(false);
      expect(s.earlierCalls.length).toBe(1 + control.limits.aiRetries);
      expect(s.calls.filter(isDraft).length).toBe(0);
    });

    it('asks again a reply cut off, and fails only when it is cut off again', async () => {
      const cut = () => { throw cutOff('The reply was cut off.'); };
      const once = await drafted((c, n) => (n === 1 ? cut() : search(c)));
      expect(once.r.ok).toBe(true);
      const always = await drafted(cut);
      expect(always.r.ok).toBe(false);
      expect(always.s.earlierCalls.length).toBeGreaterThan(1);
      expect(always.s.calls.filter(isDraft).length).toBe(0);
    });

    it('asks again a reply with nothing in it', async () => {
      const { s, r } = await drafted((c, n) => (n === 1 ? '' : search(c)));
      expect(r.ok).toBe(true);
      expect(s.calls.find(isDraft)!.prompt).toContain(qid(1));
    });
  });

  describe('the rules hold however the model writes its reply and calls its tools', () => {
    const searchThenAnswer = (c: Call) => (c.prompt.includes('You searched Q&A')
      ? { tool: 'answer', earlier: rowsIn(c) } : { tool: 'search', query: 'lock-up' });
    const run = async (earlier: (c: Call, n: number) => unknown, more: object = {}) => {
      const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, { earlier, ...more });
      await deal(s.repo);
      await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
      return { s, r: await draftOf(s) };
    };

    it.each(['inline', 'hybrid', 'native'] as const)('drafts with the earlier response in %s mode', async (mode) => {
      const { s, r } = await run(searchThenAnswer, { toolCalls: mode });
      expect(r.ok).toBe(true);
      expect(s.earlierCalls.length).toBe(2);
      expect(s.calls.find(isDraft)!.prompt).toContain(qid(1));
    });

    it('asks again an answer written with words around its JSON when it comes before any search', async () => {
      const { r } = await run(() => 'Here is my answer: {"earlier": []}');
      expect(r.ok).toBe(false);
    });

    it('asks again an answer written with words around its JSON that names a question it was not shown', async () => {
      const wrapped = (c: Call) => (c.prompt.includes('You searched Q&A')
        ? `Found: {"earlier": ["${qid(99)}", "${qid(1)}"]}` : { tool: 'search', query: 'lock-up' });
      const { r } = await run(wrapped);
      expect(r.ok).toBe(false);
    });

    /** a service that sends words along with a tool call, as some services do */
    const wordsWithCalls = (s: ReturnType<typeof setup>) => {
      const converse = s.svc.converse.bind(s.svc);
      s.svc.converse = async (input) => {
        const r = await converse(input);
        return r.calls?.length ? { ...r, text: 'I will call a tool now.' } : r;
      };
    };
    const runWithWords = async (earlier: (c: Call, n: number) => unknown, mode: 'hybrid' | 'native') => {
      const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, { earlier, toolCalls: mode });
      wordsWithCalls(s);
      await deal(s.repo);
      await questions(s.repo, [answered(1, 'Which lock-up ratio applies?')]);
      return { s, r: await draftOf(s) };
    };

    it.each(['hybrid', 'native'] as const)('applies both rules to a %s call that comes with words', async (mode) => {
      const first = await runWithWords(() => ({ tool: 'answer', earlier: [] }), mode);
      expect(first.r.ok).toBe(false);
      const unseen = (c: Call) => (c.prompt.includes('You searched Q&A')
        ? { tool: 'answer', earlier: [qid(99), qid(1)] } : { tool: 'search', query: 'lock-up' });
      const second = await runWithWords(unseen, mode);
      expect(second.r.ok).toBe(false);
      const fine = await runWithWords(searchThenAnswer, mode);
      expect(fine.r.ok).toBe(true);
      expect(fine.s.calls.find(isDraft)!.prompt).toContain(qid(1));
    });

    it('asks again a bare list of ids that names a question it was not shown', async () => {
      const unseen = (c: Call) => (c.prompt.includes('You searched Q&A')
        ? JSON.stringify([qid(99), qid(1)]) : { tool: 'search', query: 'lock-up' });
      const { r } = await run(unseen);
      expect(r.ok).toBe(false);
    });

    it('reads a bare list of ids after a search as the answer, not as a tool', async () => {
      const bare = (c: Call) => (c.prompt.includes('You searched Q&A')
        ? JSON.stringify([qid(1)]) : { tool: 'search', query: 'lock-up' });
      const { s, r } = await run(bare);
      expect(r.ok).toBe(true);
      expect(s.calls.find(isDraft)!.prompt).toContain(qid(1));
    });
  });

  it('fails the draft rather than reuse an eligible question it was not shown, even with retries off', async () => {
    const s = setup((c) => (isDraft(c) ? { status: 'none' } : {}), { d1: [FA] }, {
      retry: { retries: 0, sleep: async () => {} },
      earlier: (c) => (c.prompt.includes('You searched')
        ? { earlier: [qid(1)] } : { tool: 'search', query: 'interconnection' }),
    });
    await deal(s.repo);
    await questions(s.repo, [
      answered(1, 'Which lock-up ratio applies?'), answered(2, 'The interconnection timetable?'),
    ]);
    expect((await draftOf(s)).ok).toBe(false);
    expect(s.calls.filter(isDraft).length).toBe(0);
  });
});
