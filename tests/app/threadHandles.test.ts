import { describe, expect, it } from 'vitest';
import { carriedThread, localConversations } from '../../src/app/threads';
import { MemoryLocal } from '../adapters/local';

describe('shared conversation log thread handles', () => {
  const sharedThread = {
    id: 'conv_shared',
    model: 'standard',
    tokens: 150,
    opened: [{ dealId: 'd', docId: 'credit-agreement', listed: true }],
    questions: ['q_covenant'],
    transcript: 'transcript_1',
    calls: ['call_answer'],
  };

  it.each([
    { name: 'null', listedHandles: null, expected: {} },
    { name: 'a mixed-type list', listedHandles: ['doc_schedule', 7], expected: {} },
    {
      name: 'a valid list',
      listedHandles: ['doc_schedule', 'doc_terms'],
      expected: { listedHandles: ['doc_schedule', 'doc_terms'] },
    },
    { name: 'an empty list', listedHandles: [], expected: { listedHandles: [] } },
    { name: 'an omitted list', listedHandles: undefined, expected: {} },
  ])('carries on a shared-log thread with $name', ({ listedHandles, expected }) => {
    const logged = JSON.parse(JSON.stringify({ ...sharedThread, listedHandles }));
    const earlier = { ...sharedThread, id: 'conv_earlier', listedHandles: ['doc_earlier'] };
    const carried = carriedThread([
      { role: 'ai', state: 'done', thread: earlier },
      { role: 'ai', state: 'done', thread: logged },
    ]);
    expect(carried).toStrictEqual({ ...sharedThread, ...expected });
  });

  it('loads only conversations with a complete saved model thread', async () => {
    const local = new MemoryLocal();
    const { opened: _, ...incomplete } = sharedThread;
    const reply = { id: 'answer', role: 'ai', state: 'done', text: 'Done', at: '2026-12-06' };
    const current = [{ ...reply, thread: { ...sharedThread, opened: [] } }];
    local.write('threads', { current, incomplete: [{ ...reply, thread: incomplete }] });
    expect(await localConversations(local).load()).toEqual({ ok: true, value: { current } });
  });
});
