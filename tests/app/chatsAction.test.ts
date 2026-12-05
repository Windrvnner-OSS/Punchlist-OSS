import { expect, test, vi } from 'vitest';
import { queueConversation } from '../../src/app/conversationIntake';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('lists and reads saved conversations through the desktop catalog, including after restart', async () => {
  const sources = [{ doc: 'Lease.pdf', docId: 'lease', loc: 'p. 2', quote: 'The lease term is ten years.' }];
  const { store, kv, local } = make({ ai: { answer: async () => ok({ text: 'Ten years.', sources }) } });
  const dealId = await deal(store);
  for (const [conv, text] of [['c0001', 'Check the loan'], ['c0002', 'Check the lease']]) {
    const accepted = await queueConversation(store, { scope: { kind: 'deal', dealId, conv }, text }, true);
    if (!accepted.ok) throw new Error(accepted.error.message);
    await accepted.value.done;
  }
  const session = createCatalogSession(store, { kind: 'desktop' });
  expect(await session.dispatch({ name: 'Chats', input: { deal: dealId, text: 'leas' } })).toMatchObject({
    ok: true, value: { data: { items: [{ number: 2, title: 'Check the lease' }] } },
  });
  const request = { name: 'Chats', input: { deal: dealId, chat: '2' } };
  const transcript = await session.dispatch(request);
  expect(transcript).toMatchObject({ ok: true, value: { data: {
    number: 2, messages: [{ role: 'me', text: 'Check the lease' }, { role: 'ai', state: 'done', sources }],
  } } });
  expect(await session.dispatch({ name: 'Chats', input: { allDeals: true } })).toMatchObject({
    ok: true, value: { data: { items: [{ dealId }, { dealId }] } },
  });
  expect(await session.dispatch({ name: 'Chats', input: { chat: 'missing' } })).toMatchObject({
    ok: false, error: { kind: 'notFound', message: expect.stringContaining('chats') },
  });
  const again = make({ kv, local });
  await again.store.boot();
  const restarted = createCatalogSession(again.store, { kind: 'desktop' });
  expect(await restarted.dispatch(request)).toEqual(transcript);
});

test('shows the live research of an answer started by another desktop session', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const live = { steps: [{ kind: 'search' as const, text: 'Searching the lease', result: '', done: false }], ms: 20 };
  const finished = { steps: [{ ...live.steps[0], done: true }], ms: 40 };
  const { store } = make({ ai: {
    answer: async () => {
      await held;
      return ok({ text: 'Ten years.', sources: [], research: finished });
    },
    research: async () => ok(live),
  } });
  await store.boot();
  const writer = createCatalogSession(store, { kind: 'desktop' });
  const reader = createCatalogSession(store, { kind: 'desktop' });
  const request = { name: 'Chats', input: { chat: '1' } };
  try {
    expect(await writer.dispatch({
      name: 'Chat', input: { allDeals: true, message: 'Read the lease.', wait: false },
    })).toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      expect(await reader.dispatch(request)).toMatchObject({
        ok: true, value: { data: { messages: [{ role: 'me' }, { state: 'answering', research: live }] } },
      });
    }, { timeout: 2_000 });
    release();
    await vi.waitFor(async () => {
      expect(await reader.dispatch(request)).toMatchObject({
        ok: true, value: { data: { messages: [{ role: 'me' }, { state: 'done', research: finished }] } },
      });
    });
  } finally {
    release();
    await store.quiesce();
  }
});
