// @vitest-environment node
import { expect, it } from 'vitest';
import type { MemoryChange } from '../../src/ports';
import { FA, setup, val } from './aiKit';
import { recordsIn } from './reviewKit';

const topic = 'facility';
const previous = 'Historical facility was 80 million.';
const current = 'Historical facility was 90 million.';

it.each(['answered', 'failed'])('hands off memory once when draft document search ends as %s', async (outcome) => {
  const applied: { dealId: string; memory?: MemoryChange[] }[] = [];
  const { ai, repo, agentCalls } = setup(() => ({ status: 'none' }), { d1: [FA] }, {
    applyBackgroundMemory: async (dealId: string, { memory }: { memory?: MemoryChange[] }) => {
      applied.push({ dealId, memory });
    },
    agent: (call, turn) => {
      if (turn === 1) return { tool: 'memory', command: 'view', path: '/memories/facility' };
      if (turn === 2) {
        return { tool: 'memory', command: 'str_replace', path: '/memories/facility', old_str: '80', new_str: '90' };
      }
      if (outcome === 'failed') return 'Unusable search reply';
      return { items: recordsIn(call.prompt).map(({ tag }) => ({ id: tag, result: 'gap' })) };
    },
  });
  const storage = [{ topic, text: previous }];
  val(await repo.transaction({
    writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Example deal', memory: storage }, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] },
  }));

  const draft = await ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the facility size.' });

  if (outcome === 'answered') expect(val(draft).status).toBe('none');
  else expect(draft).toMatchObject({ ok: false, error: { kind: 'failed' } });
  expect(applied).toEqual([{ dealId: 'd1', memory: [{ topic, text: current }] }]);
  expect(agentCalls[0].prompt).not.toContain(previous);
  expect(agentCalls[1].prompt).toContain(previous);
  expect(val(await repo.get('deal', 'd1'))?.envelope.data).toMatchObject({ memory: storage });
});
