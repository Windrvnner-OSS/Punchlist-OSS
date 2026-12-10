import { chained } from '../../src/domain/errors';
import { expect, test, vi } from 'vitest';
import { queueConversation } from '../../src/app/conversationIntake';
import { convKey } from '../../src/app/conversationScope';
import { fail, ok, rejected } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('saves the answering model tier across restart, on failed replies too', async () => {
  const reply = ok({ text: 'The answer.', sources: [] });
  const answer = vi.fn().mockResolvedValue(reply);
  const { store, kv, local } = make({ ai: { answer } });
  const dealId = await deal(store);
  const scope = { kind: 'deal', dealId } as const;
  for (const model of [undefined, 'fast', 'fast']) {
    if (answer.mock.calls.length === 2) answer.mockResolvedValue(fail(rejected('No answer')));
    const accepted = await queueConversation(store, { scope, text: 'Check the terms.', model }, true);
    if (!accepted.ok) throw chained(accepted.error.message, accepted.error);
    await accepted.value.done;
  }
  const defaultTier = answer.mock.calls[0][0].model;
  expect(answer.mock.calls.map(([request]) => request.model)).toEqual([defaultTier, 'fast', 'fast']);
  const again = make({ kv, local });
  await again.store.boot();
  const replies = again.store.get().threads[convKey(scope)].filter(({ role }) => role === 'ai');
  expect(replies.map(({ state, model }) => [state, model])).toEqual([
    ['done', defaultTier],
    ['done', 'fast'],
    ['failed', 'fast'],
  ]);
});
