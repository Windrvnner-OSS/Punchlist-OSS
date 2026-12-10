// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { startQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { resultValue } from '../../src/domain/result';
import { RequestDraft } from '../../src/app/commands/drafts';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { canRequestDraft } from '../../src/app/commands/drafts';
import { eligibleForDraft } from '../../src/app/actions/draftAll';
import { wordingHash } from '../../src/domain/model';
import { dealQuestions } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import type { Question } from '../../src/domain/model';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { ok } from '../../src/domain/result';
import { type AiService } from '../../src/ports';
import { disk, ELSEWHERE, refuse, toAQuestion } from '../adapters/memRepo';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal, type RecoveryApp } from './recoveryKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const apps: RecoveryApp[] = [];
const QUESTIONS = portfolioQuestions();
const COLUMNS = ['Number', 'Question', 'Response', 'Submitted by'];
const MAPPING = suggestMapping(COLUMNS);
const DRAFT = 'The project company maintains the authorizations listed in Schedule 6.';
const TYPED = 'The project team will confirm the outstanding authorization numbers.';


async function fixture(size = 312) {
  const app = recoveryApp(disk());
  apps.push(app);
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const draft = vi.fn<AiService['draft']>().mockResolvedValue(ok({ status: 'found', text: DRAFT, sources: [] }));
  store.services.ai.draft = draft;
  const rows = QUESTIONS.slice(0, size).map((text, index) => [String(index + 1), text, '', 'Lender A']);
  const { rows: imported } = prepareImport(rows, MAPPING);
  const result = await store.dispatch(ImportQuestions, { dealId, rows: imported }, { quiet: true });
  expect(result).toMatchObject({ ok: true });
  const questions = dealQuestions(store.get(), dealId);
  expect(questions).toHaveLength(size);
  const question = (index = 0) => store.get().questions[questions[index].id];
  return { ...app, dealId, draft, rows, question };
}

afterEach(async () => {
  for (const { store, repo } of apps.splice(0)) {
    store.closing();
    await repo.close();
  }
});

async function requestDraft(store: Store, { dealId, id: questionId }: Question) {
  return resultValue(await startQuestionDraft(store, { dealId, questionId })).opId;
}

it('requests a draft on a full portfolio, saves confirmed typing, and restores that typing on Undo', async () => {
  const { store, dealId, draft, question } = await fixture(QUESTIONS.length);
  const q = question(1034);
  const opId = await requestDraft(store, q);
  await store.settled(opId);
  expect(draft).toHaveBeenCalledExactlyOnceWith({ dealId, questionId: q.id, questionText: q.text });
  expect(question(1034).draft).toMatchObject({ status: 'found', text: DRAFT });
  const shown = store.get().questions[q.id];
  const accepted = resultValue(await acceptDraft(store, shown, { typed: TYPED, over: '' }));
  if (accepted.kind !== 'command') throw new Error('Expected the draft to become the response');
  expect(question(1034)).toMatchObject({ response: DRAFT, status: 'answered', provenance: { origin: 'ai' } });
  expect(await store.undo(accepted.opId)).toMatchObject({ ok: true });
  expect(question(1034)).toMatchObject({ response: TYPED, status: 'open', draft: { status: 'found' } });
});

it('retries a kept reply after its write attempts fail without asking the model again', async () => {
  const { store, repo, draft, question } = await fixture();
  const q = question(212);
  Object.assign(store.replyWait, { first: 10, max: 30 });
  const back = refuse(repo.shared, (text) => toAQuestion(text) && text.includes('"status":"found"'),
    () => Object.assign(new Error('Write unavailable'), { code: 'EIO' }));
  const opId = await requestDraft(store, q);
  await store.settled(opId);
  await vi.waitFor(() => expect(store.hasKeptReply(opId)).toBe(true));
  expect(question(212).draft?.status).toBe('failed');
  back();
  expect(await requestDraft(store, question(212))).toBe(opId);
  await vi.waitFor(() => expect(question(212).draft).toMatchObject({ status: 'found', text: DRAFT, opId }));
  expect(draft).toHaveBeenCalledTimes(1);
  await expect(acceptDraft(store, store.get().questions[q.id])).resolves.toMatchObject({ ok: true });
});

it('keeps the stored response and draft when an older replacement base is refused', async () => {
  const { store, repo, question } = await fixture();
  const q = question(81);
  const opId = await requestDraft(store, q);
  await store.settled(opId);
  const theirs = 'The remaining authorizations arrived with the supplemental disclosure.';
  const coworker = { ...ELSEWHERE, at: '2026-11-19T10:05:00.000Z' };
  repo.peer.change('question', q.id, { ...question(81), response: theirs, updatedAt: coworker.at }, coworker);
  await repo.sync();
  await vi.waitFor(() => expect(question(81).response).toBe(theirs));
  const shown = store.get().questions[q.id];
  const accepted = await acceptDraft(store, shown, { typed: TYPED, over: '' });
  expect(accepted).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(question(81)).toMatchObject({ response: theirs, draft: { status: 'found', text: DRAFT } });
});

it('shares single-request rules while Draft all limits replacements on a portfolio', async () => {
  const { store, dealId, question } = await fixture(QUESTIONS.length);
  const q = question(2020);
  const draft = { status: 'found' as const, forWording: wordingHash(q.text), text: DRAFT, sources: [],
    at: q.updatedAt, opId: 'op_example' };
  for (const [record, single, batch] of [
    [q, true, true], [{ ...q, draft }, true, false], [{ ...q, draft: { ...draft, status: 'failed' } }, true, true],
    // a draft that found nothing is asked again, as new documents may answer it
    [{ ...q, draft: { ...draft, status: 'none', text: '' } }, true, true],
    [{ ...q, text: q.text + '?', draft }, true, true], [{ ...q, response: TYPED }, true, false],
    [{ ...q, text: ' ' }, false, false], [{ ...q, status: 'closed' }, false, false],
  ] as const) {
    expect(canRequestDraft(record)).toBe(single);
    expect(eligibleForDraft(record)).toBe(batch);
  }
  const target = { dealId, questionId: q.id };
  for (const [record, empty, message] of [
    [{ status: 'closed', text: '', response: TYPED }, true, 'This question already has a response'],
    [{ status: 'closed', text: '', response: TYPED }, false, 'Only an open question can be drafted'],
    [{ status: 'open', text: '   ' }, false, 'Write the question first'],
  ] as const) {
    Object.assign(store.get().questions[q.id], record);
    expect(await store.dispatch(RequestDraft, { ...target, empty }, { quiet: true }))
      .toMatchObject({ ok: false, error: { message } });
  }
});

async function acceptDraft(store: Store, question: Question, replacement?: { typed: string; over: string }) {
  const session = createCatalogSession(store);
  const { dealId, id: questionId } = question;
  try {
    const result = await session.dispatch({ name: 'AcceptDraft', input: { dealId, questionId, replacement } });
    return result.ok && result.value.kind === 'confirmation'
      ? await session.confirm(result.value.receipt, { kind: 'approve' }) : result;
  } finally {
    session.dispose();
  }
}
