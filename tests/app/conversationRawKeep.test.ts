import { expect, test, vi } from 'vitest';
import { localConversations } from '../../src/app/threads';
import { MemoryLocal } from '../adapters/local';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const message = (id: string, role: 'me' | 'ai', text: string) =>
  ({ id, role, state: 'done', text, at: '2026-11-19T10:00:00.000Z' }) as const;
const chatKey = (n: number) => `all:c${String(n).padStart(4, '0')}`;

/** 500 chats with 4 slots each: 2,000 messages, odd chats hold an unreadable slot and an unknown field. */
function seededChats() {
  const chats: Record<string, unknown[]> = {};
  for (let n = 1; n <= 500; n++) {
    const odd = n % 2 === 1;
    chats[chatKey(n)] = [
      message(`q${n}`, 'me', `Question ${n}`),
      odd ? 'unreadable slot' : message(`x${n}`, 'me', `Follow-up ${n}`),
      { ...message(`a${n}`, 'ai', `Answer ${n}`), futureField: { n } },
      message(`z${n}`, 'me', `Last ${n}`),
    ];
  }
  return chats;
}

/** 1,000 suggestion facts: two per chat on the first 500 chats, the second one unreadable. */
function seededFacts() {
  const facts: Record<string, unknown[]> = {};
  for (let n = 1; n <= 500; n++) {
    facts[chatKey(n)] = [
      { answer: `a${n}`, question: 'q1', text: 'Original wording?', proposed: true, order: 0 },
      { answer: `a${n}`, question: 'q2', putAway: 'bad' },
    ];
  }
  return facts;
}

test('local chat save keeps raw messages and facts', async () => {
  const local = new MemoryLocal();
  const chats = seededChats();
  const facts = seededFacts();
  local.write('threads', chats);
  local.write('threadsSuggested', facts);
  const conversations = localConversations(local);
  const updated = { ...message('a7', 'ai', 'Answer 7, reworded'), at: '2026-11-20T10:00:00.000Z' } as const;
  expect(await conversations.save(chatKey(7), [updated])).toMatchObject({ ok: true });
  const kept = local.read('threads') as Record<string, unknown[]>;
  expect(kept[chatKey(7)]).toEqual([chats[chatKey(7)][0], 'unreadable slot', { ...updated, futureField: { n: 7 } },
    chats[chatKey(7)][3]]);
  expect({ ...kept, [chatKey(7)]: chats[chatKey(7)] }).toEqual(chats);
  const fact = { answer: 'a9', question: 'q3', text: 'New wording?', proposed: true, order: 1 } as const;
  expect(await conversations.saveSuggested(chatKey(9), fact)).toMatchObject({ ok: true });
  const keptFacts = local.read('threadsSuggested') as Record<string, unknown[]>;
  expect(keptFacts[chatKey(9)]).toEqual([...facts[chatKey(9)], fact]);
  expect({ ...keptFacts, [chatKey(9)]: facts[chatKey(9)] }).toEqual(facts);
  const reloaded = await localConversations(local).load();
  expect(reloaded).toMatchObject({ ok: true });
  if (reloaded.ok) expect(reloaded.value[chatKey(7)].map(({ id }) => id)).toEqual(['q7', 'a7', 'z7']);
});

test.each([
  ['threads', ['not', 'a', 'map']],
  ['threadsSuggested', 'not a map'],
])('a bad %s root is not replaced by a save', async (key, root) => {
  const local = new MemoryLocal();
  local.write(key, root);
  const conversations = localConversations(local);
  const fact = { answer: 'a1', question: 'q1', text: 'Wording?', proposed: true, order: 0 } as const;
  const attempt = key === 'threads'
    ? conversations.save(chatKey(1), [message('q1', 'me', 'Question')])
    : conversations.saveSuggested(chatKey(1), fact);
  await expect(attempt).rejects.toThrow('not a map');
  expect(local.read(key)).toEqual(root);
});
