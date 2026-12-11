import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { MemoryLocal } from '../adapters/local';
import { processTimeout } from '../deadlines';
import { make } from './conversationsKit';

vi.setConfig({ testTimeout: processTimeout });

const message = (id: string, role: 'me' | 'ai', text: string) =>
  ({ id, role, state: 'done', text, at: '2026-11-19T10:00:00.000Z' }) as const;
const chatKey = (n: number) => `all:c${String(n).padStart(4, '0')}`;

test('chats and chat detail name damaged saved messages and suggestions', async () => {
  const local = new MemoryLocal();
  local.write('threads', {
    [chatKey(1)]: [message('q1', 'me', 'Question one'), message('a1', 'ai', 'Answer one')],
    [chatKey(2)]: ['damaged'],
    [chatKey(3)]: [message('q3', 'me', 'Question three'), null],
  });
  local.write('threadsSuggested', {
    [chatKey(1)]: [{ answer: 'a1', question: 'q1', putAway: 'bad' }],
  });
  const { store } = make({ local });
  await store.boot();
  const session = createCatalogSession(store);
  const list = await session.dispatch({ name: 'Chats', input: { allDeals: true } });
  expect(list).toMatchObject({ ok: true, value: { data: {
    items: [{ key: chatKey(1), damaged: true }, { key: chatKey(3), damaged: true }],
    damaged: [
      { saved: 'messages', key: chatKey(2), slot: 0 },
      { saved: 'messages', key: chatKey(3), slot: 1 },
      { saved: 'suggestions', key: chatKey(1), slot: 0 },
    ],
  } } });
  const detail = await session.dispatch({ name: 'Chats', input: { chat: chatKey(1) } });
  expect(detail).toMatchObject({ ok: true, value: { data: {
    damaged: [{ saved: 'suggestions', key: chatKey(1), slot: 0 }],
  } } });
  const json = JSON.stringify(detail);
  expect(json).not.toContain('"bad"');
});
