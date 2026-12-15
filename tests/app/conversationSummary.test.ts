import { expect, it, vi } from 'vitest';
import { convKey } from '../../src/app/conversationScope';
import { conversationLog } from '../../src/backend/conversationLog';
import { ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { Mem } from '../adapters/memRepo';
import { ask } from './conversationFixtures';
import { make } from './conversationsKit';

const summarized = (upTo: string) => ok({
  text: 'An answer', sources: [], summary: { text: 'The talk so far.', upTo },
  thread: { id: 'kept', model: 'standard', tokens: 20, opened: [], questions: [] },
});

it('keeps the summary a long chat was answered with, and gives it to the next question with the message ids', async () => {
  const shared = new Mem();
  const open = () => conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe' });
  const answer = vi.fn<AiService['answer']>().mockResolvedValue(summarized('first'));
  const { store } = make({ conversations: open(), ai: { answer } });
  const scope = { kind: 'all', conv: 'csummary' } as const;
  const key = convKey(scope);
  await store.boot();
  await ask(store, scope, 'First question');
  await ask(store, scope, 'Second question');
  const second = answer.mock.calls[1][0];
  expect(second.summary).toEqual({ text: 'The talk so far.', upTo: 'first' });
  expect(second.history.every((message) => typeof message.id === 'string' && message.id.length > 0)).toBe(true);

  const peer = open();
  const saved = resultValue(await peer.load())[key];
  expect(saved.find((message) => message.role === 'ai')?.summary).toEqual({ text: 'The talk so far.', upTo: 'first' });

  // a message the summary covers is corrected on a peer: the summary no longer stands for it
  resultValue(await peer.save(key, [{ ...saved[0], text: 'Corrected first question' }]));
  await store.loadConversations();
  await ask(store, scope, 'Third question');
  expect(answer.mock.calls[2][0].summary).toBeUndefined();
  peer.close();
  await store.quiesce();
});

it('carries the summary on a conversation kept only on this PC', async () => {
  const answer = vi.fn<AiService['answer']>().mockResolvedValue(summarized('first'));
  const { store } = make({ ai: { answer } });
  const scope = { kind: 'all', conv: 'clocal' } as const;
  await store.boot();
  await ask(store, scope, 'First question');
  await ask(store, scope, 'Second question');
  expect(answer.mock.calls[1][0].summary).toEqual({ text: 'The talk so far.', upTo: 'first' });
  await store.quiesce();
});
