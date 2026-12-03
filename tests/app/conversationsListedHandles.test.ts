import { describe, it, expect } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { carriedThread } from '../../src/app/threads';
import { make } from './conversationsKit';

describe('conversations', () => {
  it('loads every kept message when some threads have malformed listed handles', async () => {
    const local = new MemoryLocal();
    const thread = {
      id: 'conv_1',
      model: 'standard',
      tokens: 150,
      opened: [{ dealId: 'd', docId: 'credit-agreement' }],
      questions: ['q_covenant'],
      transcript: 'transcript_1',
      call: 'call_answer',
    };
    const messages = Array.from({ length: 200 }, (_, index) => {
      const at = new Date(Date.UTC(2026, 10, 9, 10, index)).toISOString();
      const listedHandles = ['doc_schedule'];
      return [
        { id: `q${index}`, role: 'me', text: `What is the lock-up ratio in draft ${index + 1}?`, state: 'done', at },
        {
          id: `a${index}`, role: 'ai', text: 'The lock-up ratio is 1.25x.', state: 'done', at,
          thread: { ...thread, tokens: thread.tokens + index * 100, listedHandles },
        },
      ];
    }).flat();
    const malformed = new Map<string, unknown>([['a42', null], ['a199', ['doc_schedule', 7]]]);
    const stored = messages.map((message) => malformed.has(message.id)
      ? { ...message, thread: { ...message.thread, listedHandles: malformed.get(message.id) } }
      : message);
    local.write('threads', { home: stored });
    const { store } = make({ local });
    await store.boot();
    const loaded = store.get().threads.home;
    const expected = messages.map((message) => {
      if (!message.thread || !malformed.has(message.id)) return message;
      const { listedHandles: _, ...keptThread } = message.thread;
      return { ...message, thread: keptThread };
    });
    expect(loaded).toEqual(expected);
  });

  it('carries on a thread with malformed handles read from a shared conversation log', () => {
    const thread = {
      id: 'conv_shared',
      model: 'standard',
      tokens: 150,
      opened: [{ dealId: 'd', docId: 'credit-agreement' }],
    };
    const logged = JSON.parse(JSON.stringify({ ...thread, listedHandles: ['doc_schedule', 7] }));
    expect(carriedThread([{ role: 'ai', state: 'done', thread: logged }])).toEqual(thread);
  });
});
