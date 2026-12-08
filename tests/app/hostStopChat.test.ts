// @vitest-environment node
// #2009: a chat answer outlives its request (--no-wait) but not the host. When the host stops, the answer's model call
// ends, the Store's drain completes, and the person's message stays with its reply marked failed, to be asked again.
import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import { make } from './conversationsKit';
import { hungModel } from './stopStandIn';

it('ends a --no-wait chat answer when the host stops, keeping the message to ask again', async () => {
  const host = new AbortController();
  const hung = hungModel();
  const { store } = make({ ai: { answer: hung.call as never }, stopping: host.signal });
  await store.boot();
  const { dispatch } = createCatalogSession(store);
  resultValue(await dispatch({ name: 'Chat', input: { allDeals: true, message: 'What changed?', wait: false } }));
  await expect.poll(() => hung.calls).toBe(1);
  host.abort(new Error('The host is stopping'));
  await store.quiesce();
  const messages = Object.values(store.get().threads).flat();
  expect(messages.map((message) => [message.role, message.state])).toEqual([['me', 'done'], ['ai', 'failed']]);
  expect(messages[0].text).toBe('What changed?');
});
