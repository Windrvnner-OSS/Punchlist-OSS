import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { make } from './conversationsKit';

test('the catalog exposes saved chats to hosted callers, not the private model call', async () => {
  const { store } = make();
  await store.boot();
  const session = createCatalogSession(store, { kind: 'internal' });
  expect(session.describe().map(({ name }) => name)).toEqual(expect.arrayContaining(['Chat', 'Chats']));
  expect(await session.dispatch({ name: 'Ask', input: { message: 'Read the terms.' } }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
});

test('chat commands are not exposed in either legacy in-process catalog', async () => {
  const { store } = make();
  await store.boot();
  for (const kind of ['internal', 'outside'] as const) {
    const session = createCatalogSession(store, { kind }, undefined, 'inProcess');
    for (const name of ['Chat', 'Chats']) {
      expect(session.describe().map((entry) => entry.name)).not.toContain(name);
      expect(await session.dispatch({ name, input: {} })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    }
  }
});

test.each([
  { name: 'SubmitConversation', input: { scope: { kind: 'all' } } },
  { name: 'RetryConversation', input: { scope: { kind: 'all' }, messageId: 'answer' } },
  { name: 'StopConversation', input: { scope: { kind: 'all' }, messageId: 'answer' } },
])('refuses retired conversation request $name', async (request) => {
  const { store } = make();
  await store.boot();
  const session = createCatalogSession(store, { kind: 'outside' });
  expect(await session.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
});
