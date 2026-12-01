// @vitest-environment node
// A table over the actions: each refusal a caller can get, with its kind and its stable reason (#1617). A caller tells
// refusals apart by these, never by reading the words. A refusal that comes from `Store.dispatch` as a conflict or as
// two open versions is typed in tests/app/draftReplyKept.test.ts and tests/app/interruptedRetry.test.ts.
import { describe, expect, it } from 'vitest';
import type { Action } from '../../src/app/action';
import { ACTIONS } from '../../src/app/actions/all';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { Ask } from '../../src/app/actions/ask';
import { CheckAnswer } from '../../src/app/actions/checkAnswer';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { DraftAll } from '../../src/app/actions/draftAll';
import { OpenGaps } from '../../src/app/actions/openGaps';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { IndexingProgress } from '../../src/app/actions/indexingProgress';
import { LookForNewDocuments } from '../../src/app/actions/lookForNewDocuments';
import { ReadCitedPage } from '../../src/app/actions/readCitedPage';
import { SearchDeal } from '../../src/app/actions/searchDeal';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { mockDocId } from '../../src/adapters/mocks';
import { dealQuestions } from '../../src/app/state';
import type { Failure } from '../../src/domain/result';
import { largeDeal, make, QUESTIONS, refusal } from './dealKit';

type Expected = { kind: Failure['kind']; reason?: string };
type Row = {
  action: Action<any, any, any>;
  refusal: string;
  expected: Expected;
  run: () => Promise<Failure | null | undefined>;
};

const MISSING = { kind: 'notFound' } as const;
const NOT_OFFERED = { kind: 'rejected' } as const;
const INVALID = { kind: 'invalid' } as const;
const SIGNED_OUT = { kind: 'rejected', reason: 'signedOut' } as const;

/** The deal the rows share: 2,000 questions and 150 findings, built once. */
async function sharedDeal(ai: Record<string, unknown> = {}) {
  const made = make({ ai });
  const dealId = await largeDeal(made);
  const questionId = dealQuestions(made.store.get(), dealId)[0].id;
  return { made, dealId, questionId };
}

const rows = (): Row[] => {
  const gone = { dealId: 'nope' };
  const onDeal = (action: Action<any, any, any>, refusalName: string, expected: Expected,
    run: (shared: Awaited<ReturnType<typeof sharedDeal>>) => Promise<Failure | null | undefined>, ai = {}): Row => ({
    action, refusal: refusalName, expected, run: async () => run(await sharedDeal(ai)),
  });
  const noDeal = (action: Action<any, any, any>, input: object): Row => ({
    action, refusal: 'a deal that is not there', expected: MISSING,
    run: async () => {
      const made = make();
      await made.store.boot();
      return refusal(await action.run(made.store, input));
    },
  });
  return [
    noDeal(CheckEverything, gone),
    noDeal(MakeDealMemo, gone),
    noDeal(DealBrief, gone),
    noDeal(OpenGaps, gone),
    noDeal(ChecklistStanding, gone),
    noDeal(Ask, { ...gone, message: 'Who signs?' }),
    noDeal(CheckAnswer, { ...gone, question: 'Who signs?', answer: 'The CEO' }),
    noDeal(DraftAll, gone),
    noDeal(ReadCitedPage, { ...gone, doc: 'Escrow.pdf', docId: mockDocId('nope', 'Escrow.pdf'), loc: 'p. 1' }),
    noDeal(IndexingProgress, gone),
    noDeal(IndexDeal, gone),
    noDeal(LookForNewDocuments, gone),
    noDeal(SearchDeal, { ...gone, query: 'x' }),
    {
      action: RequestQuestionDraft, refusal: 'a deal that is not there', expected: MISSING,
      run: async () => {
        const made = make();
        await made.store.boot();
        const input = { dealId: made.store.services.ids.next('d'), questionId: made.store.services.ids.next('q') };
        return refusal(await RequestQuestionDraft.run(made.store, input));
      },
    },
    onDeal(RequestQuestionDraft, 'a question of another deal', MISSING, async ({ made, dealId, questionId }) => {
      const other = await largeDeal(made, 'Other');
      expect(other).not.toBe(dealId);
      return refusal(await RequestQuestionDraft.run(made.store, { dealId: other, questionId }));
    }),
    onDeal(CheckEverything, 'checking is not offered', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await CheckEverything.run(made.store, { dealId })), { checkAll: undefined }),
    onDeal(ChecklistStanding, 'the checklist is not offered', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await ChecklistStanding.run(made.store, { dealId })), { checklist: undefined }),
    onDeal(CheckAnswer, 'checking an answer is not offered', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await CheckAnswer.run(made.store, { dealId, question: 'Q', answer: 'A' })), { addresses: undefined }),
    onDeal(CheckEverything, 'a check already running', NOT_OFFERED, async ({ made, dealId }) => {
      const first = CheckEverything.run(made.store, { dealId });
      const second = refusal(await CheckEverything.run(made.store, { dealId }));
      await first;
      return second;
    }),
    onDeal(SearchDeal, 'a deal that is not the person\'s own', MISSING, async ({ made, dealId }) => {
      await made.store.dispatch(SetDealMember, { dealId, on: false }, { quiet: true });
      return refusal(await SearchDeal.run(made.store, { dealId, query: 'x' }));
    }),
    onDeal(SearchDeal, 'a checklist that could not be read', { kind: 'failed' }, async ({ made, dealId }) =>
      refusal(await SearchDeal.run(made.store, { dealId, query: 'x' })), { checklist: async () => ({
      ok: false, error: { kind: 'failed', message: 'the checklist service is down' },
    }) }),
    onDeal(IndexDeal, 'a folder that is not on the deal', INVALID, async ({ made, dealId }) =>
      refusal(await IndexDeal.run(made.store, { dealId, folders: ['C:\\Deals\\Elsewhere'] }))),
    {
      action: IndexDeal, refusal: 'a deal with no folders', expected: INVALID,
      run: async () => {
        const made = make();
        await made.store.boot();
        await made.store.dispatch(CreateDeal, { name: 'Empty', folders: [] });
        const dealId = Object.values(made.store.get().deals)[0].id;
        return refusal(await IndexDeal.run(made.store, { dealId }));
      },
    },
    onDeal(LookForNewDocuments, 'nothing could be looked at', NOT_OFFERED, async ({ made, dealId }) => {
      made.store.services.docs = { ...made.store.services.docs, freshen: undefined };
      return refusal(await LookForNewDocuments.run(made.store, { dealId }));
    }),
    onDeal(RequestQuestionDraft, 'nobody signed in', SIGNED_OUT, async ({ made, dealId, questionId }) => {
      (made.store as any).set({ ...made.store.get(), signin: { out: true, sso: true, apiKey: false } });
      return refusal(await RequestQuestionDraft.run(made.store, { dealId, questionId }));
    }),
  ];
};

describe('the refusals of the actions', () => {
  it.each(rows().map((row) => [row.action.name, row.refusal, row] as const))(
    '%s: %s',
    async (_name, _what, row) => {
      const failure = await row.run();
      expect(failure).toMatchObject(row.expected);
      expect(failure?.message.length).toBeGreaterThan(0);
      if (!row.expected.reason) expect(failure).not.toHaveProperty('reason');
    },
    60_000,
  );

  it('has a row for every action', () => {
    const named = new Set(rows().map((row) => row.action.name));
    expect(ACTIONS.filter((action) => !named.has(action.name))).toEqual([]);
  });

  it('refuses a retry of an interrupted change while nobody is signed in', async () => {
    const { made, dealId, questionId } = await sharedDeal();
    const state = made.store.get();
    const op = {
      id: 'op_retry', command: 'RequestDraft', dealId, state: 'interrupted', input: { dealId, questionId },
    };
    (made.store as any).set({
      ...state, ops: { ...state.ops, [op.id]: op }, signin: { out: true, sso: true, apiKey: false },
    });
    expect(refusal((await made.store.retryOp(op.id)) as any)).toMatchObject({ kind: 'rejected', reason: 'signedOut' });
  }, 60_000);

  it('is built on a deal of 2,000 questions', async () => {
    const { made, dealId } = await sharedDeal();
    expect(dealQuestions(made.store.get(), dealId).length).toBeGreaterThanOrEqual(QUESTIONS);
  }, 60_000);
});
