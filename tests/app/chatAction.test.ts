import { expect, test, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { localConversations } from '../../src/app/threads';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('starts and continues saved deal chats by latest or by stable key', async () => {
  const answer = vi.fn().mockResolvedValue(ok({ text: 'Ten years.', sources: [] }));
  const { store, kv, local } = make({ ai: { answer } });
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  const ask = (input: object) => dispatch({ name: 'Chat', input: { dealId, ...input } });
  const lease = await ask({ message: 'Read the lease.', continue: true, model: 'fast' });
  expect(lease).toMatchObject({
    ok: true, value: { data: { chat: { number: 1 }, model: 'fast', state: 'done', text: 'Ten years.' } },
  });
  const leaseKey = lease.ok ? (lease.value as { data: { chat: { key: string } } }).data.chat.key : '';
  expect(await ask({ message: 'Read the loan.' })).toMatchObject({
    ok: true, value: { data: { chat: { number: 2 }, state: 'done' } },
  });
  expect(await ask({ message: 'Check the term again.', continue: true })).toMatchObject({
    ok: true, value: { data: { chat: { number: 2 } } },
  });
  expect(await ask({ message: 'Check the lease again.', chat: leaseKey })).toMatchObject({
    ok: true, value: { data: { chat: { number: 1 } } },
  });
  expect(await ask({ message: ' ' })).toMatchObject({ ok: false });
  expect(await ask({ message: 'Check it.', question: 'missing', finding: 'missing' })).toMatchObject({ ok: false });
  expect(await ask({ message: 'Check it.', question: 'missing' })).toMatchObject({ ok: false });
  const again = make({ kv, local });
  await again.store.boot();
  const restarted = createCatalogSession(again.store);
  expect(await restarted.dispatch({ name: 'Chats', input: { deal: dealId, chat: '1' } })).toMatchObject({
    ok: true, value: { data: { messages: [
      { text: 'Read the lease.' }, { model: 'fast' }, { text: 'Check the lease again.' }, { role: 'ai' },
    ] } },
  });
});

test('returns kept suggestion targets in both chat commands', async () => {
  const { store } = make({ ai: {
    answer: async () => ok({ text: 'The lease runs for ten years.', sources: [] }),
    suggestQuestion: async ({ questions }) => ok(questions.map(({ id }) => id)),
  } });
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  const created = await dispatch({
    name: 'CreateQuestion', input: { dealId, text: 'What is the lease term?' },
  });
  expect(created).toMatchObject({ ok: true });
  const response = await dispatch({ name: 'Chat', input: { dealId, message: 'Read the lease.' } });
  if (!response.ok || response.value.kind !== 'action') throw new Error('No chat answer');
  const data = response.value.data as { suggestions: Record<string, unknown>[]; text: string; sources: unknown[] };
  const [card] = data.suggestions;
  expect(card).toMatchObject({
    conversation: expect.any(String), answerId: expect.any(String), questionId: expect.any(String), putAway: false,
  });
  const { conversation, answerId, questionId } = card;
  const suggestion = { conversation, answerId, questionId };
  expect(await dispatch({ name: 'CheckSuggestion', input: suggestion })).toMatchObject({ ok: true });
  expect(await dispatch({ name: 'DismissSuggestion', input: suggestion })).toMatchObject({ ok: true });
  const read = await dispatch({ name: 'Chats', input: { deal: dealId, chat: '1' } });
  expect(read).toMatchObject({ ok: true, value: {
    data: { suggestions: { [String(answerId)]: [{ ...suggestion, putAway: true, verdict: expect.anything() }] } },
  } });
  expect(await dispatch({ name: 'UseAsResponse', input: {
    dealId, questionId, text: data.text, sources: data.sources,
  } })).toMatchObject({ ok: true });
});

test('serializes answers in one chat and includes the first reply in the next request', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const answer = vi.fn().mockResolvedValue(ok({ text: 'Second reply.', sources: [] }));
  answer.mockImplementationOnce(async () => {
    await held;
    return ok({ text: 'First reply.', sources: [] });
  });
  const { store } = make({ ai: { answer } });
  await store.boot();
  const start = createCatalogSession(store);
  const follow = createCatalogSession(store);
  try {
    const first = { name: 'Chat', input: { allDeals: true, message: 'First question.', wait: false } };
    const started = await start.dispatch(first);
    expect(started).toMatchObject({ ok: true, value: { data: { state: 'answering' } } });
    const key = started.ok ? (started.value as { data: { chat: { key: string } } }).data.chat.key : '';
    const second = { name: 'Chat', input: { allDeals: true, chat: key, message: 'Second question.', wait: false } };
    expect(await follow.dispatch(second)).toMatchObject({ ok: true, value: { data: { state: 'answering' } } });
    expect(answer).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls[1][0].history).toEqual([
      { id: expect.any(String), role: 'me', text: 'First question.' },
      { id: expect.any(String), role: 'ai', text: 'First reply.' },
    ]);
  } finally {
    release();
    await store.quiesce();
  }
});

test('retries a failed reply without waiting when requested', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const answer = vi.fn().mockRejectedValueOnce(new Error('No answer'))
    .mockImplementation(async () => {
      await held;
      return ok({ text: 'Recovered answer.', sources: [] });
    });
  const { store } = make({ ai: { answer } });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  try {
    const failed = await dispatch({ name: 'Chat', input: { allDeals: true, message: 'Read the terms.' } });
    expect(failed).toMatchObject({ ok: true, value: { data: { state: 'failed' } } });
    const key = failed.ok ? (failed.value as { data: { chat: { key: string } } }).data.chat.key : '';
    const retry = dispatch({ name: 'Chat', input: { allDeals: true, chat: key, retry: true, wait: false } });
    const quick = await Promise.race([retry, new Promise((resolve) => setTimeout(() => resolve('waiting'), 200))]);
    expect(quick).toMatchObject({ ok: true, value: { data: { state: 'answering' } } });
  } finally {
    release();
    await store.quiesce();
  }
});

test('uses one unnumbered chat per question or finding and refuses signed-out writes', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  expect(await dispatch({ name: 'CreateQuestion', input: { dealId, text: 'What is the lease term?' } }))
    .toMatchObject({ ok: true });
  expect(await dispatch({ name: 'CreateFinding', input: { dealId, title: 'Lease term', workstream: 'Legal' } }))
    .toMatchObject({ ok: true });
  const question = Object.values(store.get().questions)[0];
  const finding = Object.values(store.get().findings)[0];
  for (const [scope, key] of [
    [{ question: String(question.n) }, `q:${dealId}:${question.id}`],
    [{ finding: finding.id }, `f:${dealId}:${finding.id}`],
  ] as const) {
    for (const message of ['Read the lease.', 'Check the term again.']) {
      const result = await dispatch({ name: 'Chat', input: { dealId, message, ...scope } });
      expect(result).toMatchObject({ ok: true, value: { data: { chat: { key }, state: 'done' } } });
    }
    expect(store.get().threads[key]).toHaveLength(4);
  }
  const readOnly = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
  try {
    expect(await dispatch({ name: 'Chat', input: { dealId, message: 'Read the lease.' } })).toMatchObject({
      ok: false, error: { reason: 'signedOut', message: expect.stringContaining('login') },
    });
  } finally {
    readOnly.mockRestore();
  }
});

test('restores both replies when two turns have the same timestamp', async () => {
  const { store, kv, local } = make({ ai: { answer: async ({ message }) => ok({ text: message, sources: [] }) } });
  await store.boot();
  vi.spyOn(store.services.clock, 'now').mockReturnValue('2026-11-09T10:00:00.000Z');
  const { dispatch } = createCatalogSession(store);
  for (const message of ['First question.', 'Second question.']) {
    expect(await dispatch({ name: 'Chat', input: { allDeals: true, continue: true, message } })).toMatchObject({
      ok: true, value: { data: { state: 'done' } },
    });
  }
  const again = make({ kv, local });
  await again.store.boot();
  expect(await createCatalogSession(again.store).dispatch({
    name: 'Chats', input: { chat: '1' },
  })).toMatchObject({ ok: true, value: { data: { messages: [
    { role: 'me', text: 'First question.' }, { role: 'ai', text: 'First question.' },
    { role: 'me', text: 'Second question.' }, { role: 'ai', text: 'Second question.' },
  ] } } });
});

test('does not return a completed reply before its save finishes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const made = make();
  const port = localConversations(made.local);
  const save = vi.fn(async (key: string, messages: Parameters<typeof port.save>[1]) => {
    if (messages.some((message) => message.role === 'ai' && message.state === 'done')) await gate;
    return port.save(key, messages);
  });
  const store = new Store({ ...made.store.services, conversations: { ...port, save } });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  let returned = false;
  const asking = dispatch({ name: 'Chat', input: { allDeals: true, message: 'What changed?' } })
    .then((result) => {
      returned = true;
      return result;
    });
  try {
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(returned).toBe(false);
    release();
    expect(await asking).toMatchObject({ ok: true, value: { data: { state: 'done' } } });
  } finally {
    release();
    await store.quiesce();
  }
});

test.each([{ message: 'Read the lease.' }, { retry: true }])('names available models for an unknown model (%j)',
  async (input) => {
    const answer = vi.fn().mockResolvedValue(ok({ text: 'Unexpected answer.', sources: [] }));
    const { store } = make({ ai: { answer } });
    await store.boot();
    const { dispatch } = createCatalogSession(store);
    expect(await dispatch({ name: 'Chat', input: { allDeals: true, model: 'unknown', ...input } }))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown.*fast.*standard.*thorough/i) } });
    expect(answer).not.toHaveBeenCalled();
    expect(store.get().threads).toEqual({});
  });

test.each(['stop', 'retry'])('rejects a message or known model with --%s', async (flag) => {
  const { store } = make();
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  for (const extra of [{ message: 'Read the lease.' }, { model: 'fast' }]) {
    expect(await dispatch({ name: 'Chat', input: { allDeals: true, [flag]: true, ...extra } }))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/without.*message.*-m/) } });
  }
});

test.each(['stop', 'retry'])('suggests -s when the latest chat has no target for --%s', async (flag) => {
  const { store } = make();
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  await dispatch({ name: 'Chat', input: { allDeals: true, message: 'Read the lease.' } });
  expect(await dispatch({ name: 'Chat', input: { allDeals: true, [flag]: true } }))
    .toMatchObject({ ok: false, error: { message: expect.stringContaining('-s') } });
});
