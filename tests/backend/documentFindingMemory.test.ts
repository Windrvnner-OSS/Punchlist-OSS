// @vitest-environment node
import { expect, it } from 'vitest';
import { checkRoundMemory } from '../../src/backend/aiMemory';
import { StandInService } from '../../src/backend/service';
import { releaseCheckMemory } from '../../src/backend/checkMemoryHandoff';
import type { CheckSummary, MemoryChange } from '../../src/ports';
import { question } from './agentCheckToolsKit';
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

it.each(['check agent', 'document batch'] as const)('retries memory from a %s that fails after round completion',
  async (source) => {
    const dealId = 'd1';
    const round = 'round';
    const memory = [{ topic, text: current }];
    const failure = new Error('The check failed after the edit was acknowledged.');
    const saved: MemoryChange[] = [];
    let refuse = true;
    const handoff = checkRoundMemory(async () => [{ at: '', done: { round, items: [] } }], async () => undefined,
      async (_dealId, result) => {
        if (refuse) return false;
        saved.push(...result.memory ?? []);
        return true;
      });

    if (source === 'check agent') {
      const agent = handoff.checkAgentWithMemory({
        check: async () => {
          throw Object.assign(new Error('Memory read interrupted', { cause: failure }), { agentMemory: { memory } });
        },
      }, dealId, round);
      await expect(agent.check(question())).rejects.toBe(failure);
    } else {
      const service = new StandInService(({ prompt }) => prompt.includes('Read the facility') ? JSON.stringify({
        tool: 'memory', command: 'str_replace', path: '/memories/facility', old_str: '80', new_str: '90',
      }) : '{}');
      await expect(handoff.withDocumentCheck(dealId, [{ topic, text: previous }], round, 3, async (run) => {
        await run.send({ model: 'fast', prompt: 'Read the facility', service });
        throw failure;
      })).rejects.toBe(failure);
    }

    expect(saved).toEqual([]);
    refuse = false;
    await handoff.retryBackgroundMemory(dealId);
    expect(saved).toEqual(memory);
  });

it('retries memory from a foreground check whose save was refused after the round completed', async () => {
  const dealId = 'd1';
  const memory = [{ topic, text: current }];
  const saved: MemoryChange[] = [];
  let refuse = false;
  const handoff = checkRoundMemory(async () => [], async () => undefined, async (_dealId, result) => {
    if (refuse) return false;
    saved.push(...result.memory ?? []);
    return true;
  });
  const summary = { memory } as unknown as CheckSummary;
  const result = await handoff.withForegroundCheck(dealId, async () => ({ ok: true, value: summary }));
  expect(result).toMatchObject({ ok: true, value: { memory } });
  // The command's own save was refused, as storage was full.
  releaseCheckMemory((result as { value: CheckSummary }).value.memory ?? []);
  await handoff.retryBackgroundMemory(dealId);
  expect(saved).toEqual(memory);
  refuse = true;
  await handoff.retryBackgroundMemory(dealId);
  expect(saved).toEqual(memory);
});
