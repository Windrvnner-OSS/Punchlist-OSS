import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok, rejected } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

async function twoChats() {
  const answer = vi.fn().mockResolvedValueOnce(fail(rejected('No answer')))
    .mockResolvedValue(ok({ text: 'Done.', sources: [] }));
  const { store } = make({ ai: { answer } });
  const dealId = await deal(store);
  const { dispatch } = createCatalogSession(store);
  const ask = (input: object) => dispatch({ name: 'Chat', input: { dealId, ...input } });
  const first = await ask({ message: 'Read the lease.' });
  const second = await ask({ message: 'Read the loan.' });
  type Data = { data: { chat: { key: string } } };
  const keyOf = (reply: typeof first) => (reply.ok ? (reply.value as Data).data.chat.key : '');
  return { ask, dispatch, answer, first: keyOf(first), second: keyOf(second), store, dealId };
}

const NUMBER_REFUSED = { ok: false, error: { message: expect.stringContaining('chat key') } };

test('a chat write by display number is refused and writes nothing', async () => {
  const { ask, answer, store } = await twoChats();
  const calls = answer.mock.calls.length;
  const threads = JSON.stringify(store.get().threads);
  // chat 1 is the failed one, so a retry by number would have written to it
  expect(await ask({ message: 'Check the lease again.', chat: '1' })).toMatchObject(NUMBER_REFUSED);
  expect(await ask({ chat: '1', retry: true })).toMatchObject(NUMBER_REFUSED);
  expect(await ask({ chat: '2', stop: true })).toMatchObject(NUMBER_REFUSED);
  expect(answer.mock.calls).toHaveLength(calls);
  expect(JSON.stringify(store.get().threads)).toBe(threads);
});

test('a chat write by the stored key reaches that chat, whatever its display number is', async () => {
  const { ask, first, second, store } = await twoChats();
  expect(await ask({ chat: first, retry: true }))
    .toMatchObject({ ok: true, value: { data: { chat: { key: first, number: 1 } } } });
  expect(await ask({ message: 'Check the loan again.', chat: second }))
    .toMatchObject({ ok: true, value: { data: { chat: { key: second, number: 2 } } } });
  expect(store.get().threads[first]).toHaveLength(2);
  expect(store.get().threads[second]).toHaveLength(4);
});
