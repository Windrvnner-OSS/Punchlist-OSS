import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

async function twoChats() {
  const answer = vi.fn().mockResolvedValue(ok({ text: 'Done.', sources: [] }));
  const { store } = make({ ai: { answer } });
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  const ask = (input: object) => dispatch({ name: 'Chat', input: { dealId, ...input } });
  const first = await ask({ message: 'Read the lease.' });
  const second = await ask({ message: 'Read the loan.' });
  const keyOf = (reply: typeof first) => (reply.ok ? (reply.value as any).data.chat.key as string : '');
  return { ask, dispatch, answer, first: keyOf(first), second: keyOf(second), store, dealId };
}

test('a chat write by display number is refused and writes nothing', async () => {
  const { ask, answer, store } = await twoChats();
  const calls = answer.mock.calls.length;
  const threads = JSON.stringify(store.get().threads);
  expect(await ask({ message: 'Check the lease again.', chat: '1' })).toMatchObject({ ok: false });
  expect(await ask({ chat: '2', stop: true })).toMatchObject({ ok: false });
  expect(await ask({ chat: '2', retry: true })).toMatchObject({ ok: false });
  expect(answer.mock.calls).toHaveLength(calls);
  expect(JSON.stringify(store.get().threads)).toBe(threads);
});

test('a chat write by the stored key reaches that chat, whatever its display number is', async () => {
  const { ask, first, second, store } = await twoChats();
  expect(await ask({ message: 'Check the lease again.', chat: first }))
    .toMatchObject({ ok: true, value: { data: { chat: { key: first, number: 1 } } } });
  expect(await ask({ message: 'Check the loan again.', chat: second }))
    .toMatchObject({ ok: true, value: { data: { chat: { key: second, number: 2 } } } });
  expect(store.get().threads[first]).toHaveLength(4);
  expect(store.get().threads[second]).toHaveLength(4);
});
