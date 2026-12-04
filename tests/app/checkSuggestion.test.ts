// @vitest-environment node
import { windowCatalog } from '../../src/app/windowCatalog';
import { expect, it, vi } from 'vitest';
import { CheckSuggestion } from '../../src/app/actions/checkSuggestion';
import { CreateQuestion, EditQuestionField, SetQuestionStatus } from '../../src/app/commands/questions';
import { askVerdict, convKey } from '../../src/app/conversations';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { suggestedCards } from '../../src/app/suggestedQuestion';
import { localConversations } from '../../src/app/threads';
import { fail, ok } from '../../src/domain/result';
import { val } from '../backend/reviewKit';
import { deferred } from '../fixtures/deferred';
import { deal, make } from './importKit';
import { runNoticeAction } from './runNoticeAction';

const text = 'Which version of the agreement was signed?';
const answer: Message = {
  id: 'answer', role: 'ai', state: 'done', text: 'The June version was signed.', at: '2026-11-01T00:00:01Z',
};
const verdict = { verdict: 'yes', why: 'It names the signed version.' } as const;
const proposal = (question: string) => ({ answer: answer.id, question, text, proposed: true, order: 0 } as const);

async function setup() {
  const { store } = make();
  const addresses = vi.spyOn(store.services.ai, 'addresses').mockResolvedValue(ok(verdict));
  const dealId = await deal(store);
  val(await store.dispatch(CreateQuestion, { dealId, text }));
  const questionId = Object.values(store.get().questions)[0].id;
  const scope = { kind: 'deal', dealId, conv: 'c0001' } as const;
  const conversation = convKey(scope);
  const prompt: Message = {
    id: 'prompt', role: 'me', state: 'done', text: 'What do we know about signing?', at: '2026-11-01T00:00:00Z',
  };
  store.setThread(conversation, [prompt, answer]);
  val(await store.keepSuggested(conversation, proposal(questionId)));
  return { store, addresses, dealId, conversation, answerId: answer.id, questionId };
}

it('rejects extra fields in a saved suggestion check', () => {
  const input = { conversation: 'conversation', answerId: 'answer', questionId: 'question' };
  expect(CheckSuggestion.input.safeParse(input).success).toBe(true);
  expect(CheckSuggestion.input.safeParse({ ...input, answer: 'An extra answer' }).success).toBe(false);
});

it('keeps the result with the question text and restores it without asking the model again', async () => {
  const { store, addresses, dealId, conversation, questionId } = await setup();
  const check = askVerdict(store, windowCatalog(store), conversation, questionId, answer.id);
  const key = `${answer.id}|${questionId}`;
  expect(store.get().ui.verdicts[key]).toBe('asking');
  await check;
  const reopened = new Store(store.services);
  await reopened.boot();
  await reopened.loadDeal(dealId, { gaps: false });
  val(await reopened.conversationsRestored());
  const cards = suggestedCards(reopened.get(), conversation).cards.get(answer.id);
  expect(cards).toMatchObject([{ question: { id: questionId }, verdict }]);
  expect(reopened.get().suggested[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
  expect(reopened.get().ui.verdicts[key]).toBeUndefined();
  expect(addresses).toHaveBeenCalledExactlyOnceWith({ dealId, question: text, answer: answer.text });
  expect(reopened.get().questions[questionId]).toMatchObject({ status: 'open', response: '' });
});

it('discovers and dispatches the hosted check on a cold Store without a window, then reads back the log', async () => {
  const { store, addresses, dealId, conversation, answerId, questionId } = await setup();
  const cold = new Store(store.services);
  await cold.boot();
  expect(cold.get().dealLoad[dealId]).toBeUndefined();
  const peer = createCatalogSession(cold, { kind: 'outside' });
  const request = { name: 'CheckSuggestion', input: { conversation, answerId, questionId } };
  expect(peer.describe().find(({ name }) => name === request.name)).toMatchObject({
    name: request.name,
    kind: 'action',
    confirms: false,
    inputSchema: { required: ['conversation', 'answerId', 'questionId'] },
  });
  expect(val(await peer.dispatch(request))).toEqual({ kind: 'action', data: verdict });
  peer.dispose();
  const saved = val(await localConversations(store.services.local).loadSuggested());
  expect(saved[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
  expect(addresses).toHaveBeenCalledTimes(1);
});

it.each(['before the call', 'during the call'])('refuses to save a hosted check when signed out %s', async (when) => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  const readOnly = vi.spyOn(store, 'readOnly');
  const signOut = () => readOnly.mockReturnValue('Sign in to make changes');
  if (when === 'before the call') signOut();
  else {
    addresses.mockImplementationOnce(async () => {
      signOut();
      return ok(verdict);
    });
  }
  const peer = createCatalogSession(store, { kind: 'outside' });
  const result = await peer.dispatch({ name: 'CheckSuggestion', input: { conversation, answerId, questionId } });
  peer.dispose();
  expect(result).toMatchObject({ ok: false, error: { reason: 'signedOut' } });
  expect(addresses).toHaveBeenCalledTimes(when === 'before the call' ? 0 : 1);
  const saved = val(await localConversations(store.services.local).loadSuggested());
  expect(saved[conversation]).toEqual([proposal(questionId)]);
});

it('keeps a failed model check transient so the person can retry it', async () => {
  const { store, addresses, conversation, questionId } = await setup();
  addresses.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Model offline' }));
  await askVerdict(store, windowCatalog(store), conversation, questionId, answer.id);
  const key = `${answer.id}|${questionId}`;
  expect(store.get().ui.verdicts[key]).toBe('failed');
  const port = localConversations(store.services.local);
  expect(val(await port.loadSuggested())[conversation]).toEqual([proposal(questionId)]);
  await askVerdict(store, windowCatalog(store), conversation, questionId, answer.id);
  expect(store.get().ui.verdicts[key]).toBeUndefined();
  expect(val(await port.loadSuggested())[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
});

it('retries the exact verdict when local storage refuses it, without checking again', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  const local = store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((key, value) => key === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Disk full' }) : write(key, value));
  await askVerdict(store, windowCatalog(store), conversation, questionId, answerId);
  const port = localConversations(local);
  expect(val(await port.loadSuggested())[conversation]).toEqual([proposal(questionId)]);
  val(await store.loadConversations());
  expect(suggestedCards(store.get(), conversation).cards.get(answerId)?.[0].verdict).toEqual(verdict);
  const retry = store.get().ui.toasts.find(({ text }) => text.startsWith('Conversation not saved'))?.action;
  expect(retry?.label).toBe('Retry');
  refusal.mockRestore();
  val(await runNoticeAction(store, retry));
  expect(val(await port.loadSuggested())[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
  expect(addresses).toHaveBeenCalledTimes(1);
});

it('offers only a save retry when rechecking returns the same verdict and the save fails', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  await askVerdict(store, windowCatalog(store), conversation, questionId, answerId);
  const local = store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((key, value) => key === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Disk full' }) : write(key, value));
  try {
    await askVerdict(store, windowCatalog(store), conversation, questionId, answerId);
    const card = suggestedCards(store.get(), conversation).cards.get(answerId)?.[0];
    expect(card?.verdict).toEqual(verdict);
    expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
      text: expect.stringContaining('Conversation not saved'), action: expect.objectContaining({ label: 'Retry' }),
    }));
    expect(addresses).toHaveBeenCalledTimes(2);
  } finally {
    refusal.mockRestore();
  }
});

it('shows Retry when the model fails after a peer reload recreates the same kept verdict', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  val(await store.keepSuggested(conversation, { answer: answerId, question: questionId, text, verdict }));
  const called = deferred<void>();
  const reply = deferred<Awaited<ReturnType<typeof addresses>>>();
  addresses.mockImplementationOnce(() => {
    called.resolve();
    return reply.promise;
  });
  const check = askVerdict(store, windowCatalog(store), conversation, questionId, answerId);
  await called.promise;
  const before = store.get().suggested[conversation][0].verdict;
  val(await store.loadConversations());
  const reloaded = store.get().suggested[conversation][0].verdict;
  expect(reloaded).toEqual(before);
  expect(reloaded).not.toBe(before);
  reply.resolve(fail({ kind: 'failed', message: 'Model offline' }));
  await check;
  expect(store.get().ui.verdicts[`${answerId}|${questionId}`]).toBe('failed');
  const saved = val(await localConversations(store.services.local).loadSuggested());
  expect(saved[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
});

it.each(['edit', 'close', 'replace'] as const)('drops the result if the inputs change (%s)', async (change) => {
  const { store, addresses, dealId, conversation, questionId } = await setup();
  const called = deferred<void>();
  const reply = deferred<ReturnType<typeof ok<typeof verdict>>>();
  addresses.mockImplementationOnce(() => {
    called.resolve();
    return reply.promise;
  });
  const check = askVerdict(store, windowCatalog(store), conversation, questionId, answer.id);
  await called.promise;
  if (change === 'edit') {
    val(await store.dispatch(EditQuestionField, { dealId, questionId, field: 'text', value: 'When was it signed?' }));
  } else if (change === 'close') {
    val(await store.dispatch(SetQuestionStatus, { dealId, questionId, status: 'closed' }));
  } else {
    const [prompt] = store.get().threads[conversation];
    store.setThread(conversation, [prompt, { ...answer, text: 'The May version was signed.' }]);
  }
  reply.resolve(ok(verdict));
  await check;
  expect(store.get().ui.verdicts[`${answer.id}|${questionId}`]).toBeUndefined();
  const saved = val(await localConversations(store.services.local).loadSuggested());
  expect(saved[conversation]).toEqual([proposal(questionId)]);
});
