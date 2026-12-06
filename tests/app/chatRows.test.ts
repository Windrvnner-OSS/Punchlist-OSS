import { expect, test } from 'vitest';
import { chatNumbers, chatRows, resolveChat } from '../../src/app/chatRows';
import type { Message } from '../../src/app/state';
import { deal, make } from './conversationsKit';

const message = (day: number, text: string): Message => ({
  id: String(day), at: new Date(Date.UTC(2026, 0, day)).toISOString(), role: 'me', text, state: 'done',
});

test('numbers deal and Home chats separately in creation order, excluding record chats and deleted deals', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const first = `deal:${dealId}:c0001`;
  const second = `deal:${dealId}:c0002`;
  const finding = `f:${dealId}:f_${'A'.repeat(26)}`;
  const question = `q:${dealId}:q_${'A'.repeat(26)}`;
  store.publishThread(first, [message(1, 'Lockup terms'), message(8, 'Follow-up')]);
  store.publishThread('all:c0001', [message(3, 'Home terms')]);
  store.publishThread(finding, [message(4, 'Finding terms')]);
  store.publishThread(question, [message(5, 'Question terms')]);
  expect(chatNumbers(store.get(), { dealId })).toEqual(new Map([[first, 1]]));
  store.publishThread(second, [message(6, 'Unlocking costs')]);
  const state = store.get();
  expect(chatNumbers(state, { dealId })).toEqual(new Map([[first, 1], [second, 2]]));
  expect(chatNumbers(state, 'home')).toEqual(new Map([['all:c0001', 1]]));
  expect(chatRows(state, { dealId, allDeals: false, text: 'lock' }).map(({ key }) => key)).toEqual([first]);
  const rows = chatRows(state, { allDeals: true });
  expect(rows.map(({ key, number }) => [key, number])).toEqual([
    [first, undefined], [second, undefined], [question, undefined], [finding, undefined], ['all:c0001', 1],
  ]);
  expect(resolveChat(state, { dealId }, '2')).toEqual({ ok: true, value: second });
  expect(resolveChat(state, { dealId }, question)).toEqual({ ok: true, value: question });
  for (const wanted of ['9', 'unknown']) {
    expect(resolveChat(state, { dealId }, wanted)).toMatchObject({
      ok: false, error: { kind: 'notFound', message: expect.stringContaining('chats') },
    });
  }
  expect(chatRows({ ...state, deals: {} }, { allDeals: true }).map(({ key }) => key)).toEqual(['all:c0001']);
});

test('chat search uses the written text of each message, not the one-line preview or adjacent messages', () => {
  const { store } = make();
  store.publishThread('all:c0001', [message(1, 'Résumé  covenant'), message(2, 'scope details')]);
  store.publishThread('all:c0002', [message(3, 'Résumé covenant for the lenders')]);
  const keys = (text: string) => chatRows(store.get(), { allDeals: true, text }).map(({ key }) => key);
  expect(keys('RESUME COVENANT')).toEqual(['all:c0002']);
  expect(keys('resume  covenant')).toEqual(['all:c0001']);
  expect(keys('covenant scope')).toEqual([]);
});
