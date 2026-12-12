// @vitest-environment node
import { expect, test } from 'vitest';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { control } from '../../src/control';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { deal, make } from './conversationsKit';

test('pages 150 saved chats and reads every turn in a deal with more than 2,000 questions', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const session = createCatalogSession(store);
  const rows = portfolioQuestions().slice(0, 2_001).map((text, index) => ({
    n: index + 1, text, response: '', askedBy: '', received: '', workstream: '',
    priority: '', respondedBy: '', responded: '', status: '',
  } as const));
  expect(await store.dispatch(ImportQuestions, { dealId, rows })).toMatchObject({ ok: true });
  expect(Object.keys(store.get().questions)).toHaveLength(2_001);
  let firstKey = '';
  for (let index = 1; index <= 150; index++) {
    const chat = await session.dispatch({ name: 'Chat', input: { dealId, message: `Read the terms ${index}.` } });
    expect(chat).toMatchObject({ ok: true, value: { data: { chat: { number: index }, state: 'done' } } });
    if (index === 1 && chat.ok) firstKey = (chat.value as { data: { chat: { key: string } } }).data.chat.key;
  }
  for (let turn = 2; turn <= 40; turn++) {
    const input = { dealId, chat: firstKey, message: `Check turn ${turn}.` };
    const asked = await session.dispatch({ name: 'Chat', input });
    expect(asked).toMatchObject({ ok: true, value: { data: { state: 'done' } } });
  }
  const list = await session.dispatch({ name: 'Chats', input: { deal: dealId, page: 1 } });
  expect(list).toMatchObject({ ok: true, value: { data: { total: 150, items: expect.any(Array) } } });
  if (!list.ok || list.value.kind !== 'action') throw new Error('No chat list');
  const page = list.value.data as { items: { number: number }[] };
  expect(page.items).toHaveLength(control.limits.searchPage);
  expect(page.items[0].number).toBe(1);
  const read = await session.dispatch({ name: 'Chats', input: { deal: dealId, chat: '1' } });
  if (!read.ok || read.value.kind !== 'action') throw new Error('No transcript');
  const transcript = read.value.data as { messages: { text: string }[] };
  expect(transcript.messages).toHaveLength(80);
  expect(transcript.messages[78].text).toBe('Check turn 40.');
}, 10_000);
