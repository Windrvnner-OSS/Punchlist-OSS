// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { Chats } from '../../src/app/actions/chats';
import { ReadSuggestions } from '../../src/app/actions/readSuggestions';
import { CheckSuggestion } from '../../src/app/actions/checkSuggestion';
import { CreateQuestion, EditQuestionField, SetQuestionStatus } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversations';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { suggestedCards } from '../../src/app/suggestedQuestion';
import { localConversations } from '../../src/app/threads';
import { fail, ok, signedOut } from '../../src/domain/result';
import { val } from '../backend/reviewKit';
import { deferred } from '../fixtures/deferred';
import { deal, make } from './importKit';
import { runNoticeAction } from './runNoticeAction';
import { failingAtStop, hungModel, inRequest } from './stopStandIn';

function checkSuggestion(store: Store, conversation: string, questionId: string, answerId: string) {
  return createCatalogSession(store).dispatch({
    name: 'CheckSuggestion', input: { conversation, questionId, answerId },
  });
}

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
  const check = checkSuggestion(store, conversation, questionId, answer.id);
  val(await check);
  const reopened = new Store(store.services);
  await reopened.boot();
  await reopened.loadDeal(dealId, { gaps: false });
  val(await reopened.conversationsRestored());
  const cards = suggestedCards(reopened.get(), conversation).cards.get(answer.id);
  expect(cards).toMatchObject([{ question: { id: questionId }, verdict }]);
  expect(reopened.get().suggested[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
  expect(addresses).toHaveBeenCalledExactlyOnceWith({ dealId, question: text, answer: answer.text });
  expect(reopened.get().questions[questionId]).toMatchObject({ status: 'open', response: '' });
});

it('discovers and dispatches the hosted check on a cold Store without a window, then reads back the log', async () => {
  const { store, addresses, dealId, conversation, answerId, questionId } = await setup();
  const cold = new Store(store.services);
  await cold.boot();
  expect(cold.get().dealLoad[dealId]).toBeUndefined();
  const peer = createCatalogSession(cold);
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
  const peer = createCatalogSession(store);
  const result = await peer.dispatch({ name: 'CheckSuggestion', input: { conversation, answerId, questionId } });
  peer.dispose();
  expect(result).toMatchObject({ ok: false, error: { reason: 'signedOut' } });
  expect(addresses).toHaveBeenCalledTimes(when === 'before the call' ? 0 : 1);
  const saved = val(await localConversations(store.services.local).loadSuggested());
  expect(saved[conversation]).toEqual([proposal(questionId)]);
});

async function suggestionReads(fixture: Awaited<ReturnType<typeof setup>>) {
  const { store, dealId, conversation, answerId } = fixture;
  const chat = val(await Chats.run(store, { deal: dealId, chat: conversation }));
  if (!('suggestions' in chat)) throw new Error('Expected a chat transcript');
  const suggestions = val(await ReadSuggestions.run(store, { conversation }));
  return [chat.suggestions[answerId][0], suggestions[answerId][0]];
}

function holdCheck(fixture: Awaited<ReturnType<typeof setup>>) {
  const { store, addresses, conversation, questionId, answerId } = fixture;
  const called = deferred<void>();
  const reply = deferred<Awaited<ReturnType<typeof addresses>>>();
  addresses.mockImplementationOnce(() => {
    called.resolve();
    return reply.promise;
  });
  return { called: called.promise, reply, result: checkSuggestion(store, conversation, questionId, answerId) };
}

it('reads a running check and rejects a duplicate while it waits for a verdict', async () => {
  const fixture = await setup();
  const { store, conversation, questionId, answerId, addresses } = fixture;
  const running = holdCheck(fixture);
  await running.called;
  try {
    for (const row of await suggestionReads(fixture)) expect(row).toMatchObject({ check: 'asking' });
    await expect(checkSuggestion(store, conversation, questionId, answerId)).resolves.toMatchObject({
      ok: false, error: { recordId: questionId, message: 'This check is already running' },
    });
    expect(addresses).toHaveBeenCalledTimes(1);
  } finally {
    running.reply.resolve(ok(verdict));
    await running.result;
  }
  for (const row of await suggestionReads(fixture)) {
    expect(row.verdict).toEqual(verdict);
    expect(row).not.toHaveProperty('check');
  }
});

it.each(['returned', 'thrown'])('shows a %s model failure and clears it after retry', async (failure) => {
  const fixture = await setup();
  const { store, addresses, conversation, questionId, answerId } = fixture;
  if (failure === 'returned') addresses.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Model offline' }));
  else addresses.mockRejectedValueOnce(new Error('Model offline'));
  expect(await checkSuggestion(store, conversation, questionId, answerId)).toMatchObject({
    ok: false, error: { message: 'Model offline' },
  });
  for (const row of await suggestionReads(fixture)) expect(row).toMatchObject({ check: 'failed' });
  const port = localConversations(store.services.local);
  expect(val(await port.loadSuggested())[conversation]).toEqual([proposal(questionId)]);
  const retry = holdCheck(fixture);
  await retry.called;
  try {
    for (const row of await suggestionReads(fixture)) expect(row).toMatchObject({ check: 'asking' });
  } finally {
    retry.reply.resolve(ok(verdict));
    await retry.result;
  }
  for (const row of await suggestionReads(fixture)) {
    expect(row.verdict).toEqual(verdict);
    expect(row).not.toHaveProperty('check');
  }
  expect(val(await port.loadSuggested())[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
});

const exits = {
  stale: { ok: true, value: null },
  identity: { ok: false, error: { reason: 'signedOut' } },
  refused: { ok: false, error: { reason: 'signedOut' } },
  savePending: { ok: false, suggestionSavePending: true },
} as const;

it.each(Object.entries(exits))('clears a running check on %s', async (exit, expected) => {
  const fixture = await setup();
  const { store, conversation, dealId, answerId, questionId, addresses } = fixture;
  const original = store.get();
  const ready = store.get.bind(store);
  addresses.mockImplementationOnce(async () => {
    for (const row of await suggestionReads(fixture)) expect(row).toMatchObject({ check: 'asking' });
    if (exit === 'stale') {
      const [prompt] = store.get().threads[conversation];
      store.setThread(conversation, [prompt, { ...answer, text: 'The May version was signed.' }]);
    }
    if (exit === 'identity') {
      vi.spyOn(store, 'get').mockImplementation(() => ({ ...ready(), user: null }));
    }
    if (exit === 'refused') vi.spyOn(store, 'commandAdmission').mockReturnValue(fail(signedOut('Sign in')));
    if (exit === 'savePending') {
      vi.spyOn(store, 'keepSuggested').mockResolvedValueOnce(fail({ kind: 'storageFull', message: 'Disk full' }));
    }
    return ok(verdict);
  });
  const result = await CheckSuggestion.run(store, { conversation, answerId, questionId });
  expect(result).toMatchObject(expected);
  expect(store.get().activity).toMatchObject({ suggestionChecks: {} });
  vi.restoreAllMocks();
  expect(store.get().user).toEqual(original.user);
  expect(store.get().deals[dealId]).toBeDefined();
});

it('retries the exact verdict when local storage refuses it, without checking again', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  const local = store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((key, value) => key === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Disk full' }) : write(key, value));
  await checkSuggestion(store, conversation, questionId, answerId);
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
  await checkSuggestion(store, conversation, questionId, answerId);
  const local = store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((key, value) => key === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Disk full' }) : write(key, value));
  try {
    await checkSuggestion(store, conversation, questionId, answerId);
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
  const check = checkSuggestion(store, conversation, questionId, answerId);
  await called.promise;
  const before = store.get().suggested[conversation][0].verdict;
  val(await store.loadConversations());
  const reloaded = store.get().suggested[conversation][0].verdict;
  expect(reloaded).toEqual(before);
  expect(reloaded).not.toBe(before);
  reply.resolve(fail({ kind: 'failed', message: 'Model offline' }));
  expect(await check).toMatchObject({ ok: false, error: { message: 'Model offline' } });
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
  const check = checkSuggestion(store, conversation, questionId, answer.id);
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
  const saved = val(await localConversations(store.services.local).loadSuggested());
  expect(saved[conversation]).toEqual([proposal(questionId)]);
});

it('ends a check whose model call never answers when the caller stops, frees the pair and checks again', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  const hung = hungModel();
  addresses.mockImplementation(hung.call as never);
  const caller = new AbortController();
  const stopped = inRequest(caller, () => CheckSuggestion.run(store, { conversation, answerId, questionId }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  const result = await stopped;
  expect(result).toMatchObject({ ok: false, error: { message: 'The connection closed' } });
  // a stop frees the pair; it is not a failed check, which the window would show
  expect(store.get().activity.suggestionChecks).toEqual({});
  addresses.mockResolvedValue(ok(verdict));
  val(await CheckSuggestion.run(store, { conversation, answerId, questionId }));
  expect(store.get().suggested[conversation]).toEqual([{ ...proposal(questionId), verdict }]);
});

it('keeps and marks failed a provider failure of a check that lands as the caller stops', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  const failing = failingAtStop('The model service said 500: internal error');
  addresses.mockImplementation(failing.call as never);
  const caller = new AbortController();
  const check = inRequest(caller, () => CheckSuggestion.run(store, { conversation, answerId, questionId }));
  await vi.waitFor(() => expect(failing.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  const result = await check;
  expect(result).toMatchObject({ ok: false, error: { message: 'The model service said 500: internal error' } });
  // #2009: only a call the stop cut is the stop's; this check failed on its own, which the window shows
  expect(Object.values(store.get().activity.suggestionChecks)).toEqual(['failed']);
});

it('still marks a check failed when the model call ends on its own time limit, not on a stop', async () => {
  const { store, addresses, conversation, answerId, questionId } = await setup();
  addresses.mockResolvedValue(fail({ kind: 'failed', message: 'The operation was aborted due to timeout' }));
  const caller = new AbortController();
  const result = await inRequest(caller, () => CheckSuggestion.run(store, { conversation, answerId, questionId }));
  expect(result).toMatchObject({ ok: false, error: { message: 'The operation was aborted due to timeout' } });
  expect(Object.values(store.get().activity.suggestionChecks)).toEqual(['failed']);
});
