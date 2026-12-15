import { expect, it, vi } from 'vitest';
import { convKey } from '../../src/app/conversationScope';
import { conversationLog } from '../../src/backend/conversationLog';
import { ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { Mem } from '../adapters/memRepo';
import { ask } from './conversationFixtures';
import { make } from './conversationsKit';

it('carries kept model context until an earlier version is corrected on a peer', async () => {
  const shared = new Mem();
  const open = () => conversationLog({ shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe' });
  const answer = vi.fn<AiService['answer']>().mockResolvedValue(ok({
    text: 'An answer', sources: [],
    thread: { id: 'kept', model: 'standard', tokens: 20, opened: [], questions: [] },
  }));
  const { store } = make({ conversations: open(), ai: { answer } });
  const scope = { kind: 'all', conv: 'ccontext' } as const;
  const key = convKey(scope);
  await store.boot();
  await ask(store, scope, 'First question');
  await ask(store, scope, 'Second question');
  expect(answer.mock.calls[1][0].thread?.id).toBe('kept');

  const peer = open();
  const [original] = resultValue(await peer.load())[key];
  resultValue(await peer.save(key, [{ ...original, text: 'Corrected first question' }]));
  await store.loadConversations();
  await ask(store, scope, 'Third question');
  expect(answer.mock.calls[2][0].thread).toBeUndefined();
  expect(answer.mock.calls[2][0].history).toContainEqual(
    expect.objectContaining({ role: 'me', text: 'Corrected first question' }),
  );
  peer.close();
  await store.quiesce();
});
