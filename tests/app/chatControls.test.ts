import { chained } from '../../src/domain/errors';
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { latestReply, retryConversation, stopConversation } from '../../src/app/conversationControls';
import { fail, ok, rejected } from '../../src/domain/result';
import { make } from './conversationsKit';
import { queueConversation } from '../../src/app/conversationIntake';

test('retries the failed reply in place and refuses stale or finished targets', async () => {
  const answer = vi.fn().mockResolvedValueOnce(fail(rejected('No answer')))
    .mockResolvedValueOnce(ok({ text: 'Second attempt.', sources: [] }));
  const { store } = make({ ai: { answer } });
  await store.boot();
  const accepted = await queueConversation(store, { scope: { kind: 'all' }, text: 'Check the terms.' }, true);
  if (!accepted.ok) throw chained(accepted.error.message, accepted.error);
  await accepted.value.done;
  const { key, messageId } = accepted.value.receipt;
  expect(latestReply(store, key)).toEqual({ messageId, state: 'failed' });
  expect(await retryConversation(store, key, 'foreign')).toMatchObject({ ok: false });
  expect(await retryConversation(store, key, messageId)).toEqual(ok(undefined));
  expect(store.get().threads[key]).toHaveLength(2);
  expect(latestReply(store, key)).toEqual({ messageId, state: 'done' });
  expect(await retryConversation(store, key, messageId)).toMatchObject({ ok: false });
  expect(await stopConversation(store, key, messageId)).toMatchObject({ ok: false });
});

test('retries a failed reply with the model it was asked with', async () => {
  const answer = vi.fn().mockResolvedValueOnce(fail(rejected('No answer')))
    .mockResolvedValueOnce(ok({ text: 'Second attempt.', sources: [] }));
  const { store } = make({ ai: { answer } });
  await store.boot();
  const accepted = await queueConversation(
    store, { scope: { kind: 'all' }, text: 'Check the terms.', model: 'thorough' }, true);
  if (!accepted.ok) throw chained(accepted.error.message, accepted.error);
  await accepted.value.done;
  const { key, messageId } = accepted.value.receipt;
  await retryConversation(store, key, messageId);
  const tiers = answer.mock.calls.map(([request]) => request.model);
  expect(tiers[1]).toBe(tiers[0]);
  expect(store.get().threads[key]?.at(-1)).toMatchObject({ state: 'done', model: tiers[0] });
});

test('stops a running answer and returns its saved partial reply', async () => {
  let stop!: () => void;
  const held = new Promise<void>((resolve) => { stop = resolve; });
  const answer = vi.fn()
    .mockImplementationOnce(async () => {
      await held;
      return ok({ text: 'Partial answer.', sources: [] });
    })
    .mockResolvedValue(ok({ text: 'Next answer.', sources: [] }));
  const { store } = make({ ai: {
    answer,
    stop: async () => {
      stop();
      return ok(true);
    },
  } });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  try {
    const started = await dispatch({
      name: 'Chat', input: { allDeals: true, message: 'What changed?', wait: false },
    });
    expect(started).toMatchObject({ ok: true, value: { data: { state: 'answering' } } });
    const key = started.ok ? (started.value as { data: { chat: { key: string } } }).data.chat.key : '';
    expect(await dispatch({
      name: 'Chat', input: { allDeals: true, chat: key, message: 'What else?', wait: false },
    })).toMatchObject({ ok: true, value: { data: { state: 'answering' } } });
    const request = { name: 'Chat', input: { allDeals: true, chat: key, stop: true } };
    expect(await dispatch(request)).toMatchObject({
      ok: true, value: { data: { state: 'done', text: 'Partial answer.' } },
    });
    await vi.waitFor(() => expect(Object.values(store.get().threads)[0].at(-1)?.state).toBe('done'));
    expect(await dispatch(request)).toMatchObject({
      ok: false, error: { message: expect.stringContaining('running') },
    });
  } finally {
    stop();
    await store.quiesce();
  }
});

test('does not retry if a pending publication makes the store read-only', async () => {
  const answer = vi.fn().mockResolvedValueOnce(fail(rejected('Unavailable')))
    .mockResolvedValueOnce(ok({ text: 'Should not be used.', sources: [] }));
  const { store } = make({ ai: { answer } });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  expect(await dispatch({ name: 'Chat', input: { allDeals: true, message: 'What changed?' } }))
    .toMatchObject({ ok: true, value: { data: { state: 'failed' } } });
  const readOnly = vi.spyOn(store, 'readOnly');
  const off = store.subscribe((state) => {
    if (Object.values(state.threads)[0]?.at(-1)?.state === 'pending') {
      readOnly.mockReturnValue('Sign in to make changes');
    }
  });
  try {
    expect(await dispatch({ name: 'Chat', input: { allDeals: true, retry: true } })).toMatchObject({ ok: false });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(Object.values(store.get().threads)[0].at(-1)?.state).toBe('failed');
  } finally {
    off();
    readOnly.mockRestore();
  }
});
