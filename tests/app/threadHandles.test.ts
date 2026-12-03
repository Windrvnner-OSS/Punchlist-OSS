import { describe, expect, it } from 'vitest';
import { carriedThread } from '../../src/app/threads';

describe('shared conversation log thread handles', () => {
  const sharedThread = {
    id: 'conv_shared',
    model: 'standard',
    tokens: 150,
    opened: [{ dealId: 'd', docId: 'credit-agreement' }],
    questions: ['q_covenant'],
    transcript: 'transcript_1',
    call: 'call_answer',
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
    expect(carried).toEqual({ ...sharedThread, ...expected });
    if (expected.listedHandles === undefined) {
      const handles = carried && 'listedHandles' in carried ? carried.listedHandles : undefined;
      expect(handles).toBeUndefined();
    }
  });

  it('starts fresh when the latest saved thread has no opened field', () => {
    const { opened: _, ...oldThread } = sharedThread;
    const logged = JSON.parse(JSON.stringify({ ...oldThread, listedHandles: ['doc_schedule', 7] }));
    expect(carriedThread([
      { role: 'ai', state: 'done', thread: sharedThread },
      { role: 'ai', state: 'done', thread: logged },
    ])).toBeUndefined();
  });
});
