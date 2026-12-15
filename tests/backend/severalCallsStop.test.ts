// @vitest-environment node
// 8.T11: the person stops the chat while a turn's calls are running (agentCalls.ts): the call in flight is told it was
// stopped, the calls not yet started that the research was stopped before they were used, and the final answer turn
// still runs.
import { expect, it, vi } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, Ask } from '../../src/backend/agentKit';
import { NOT_STARTED_TOOL } from '../../src/backend/agentCalls';
import { FAILED_TWICE } from '../../src/backend/agentFailures';
import { STOPPED_TOOL } from '../../src/backend/agentStop';
import { currentStopSignal } from '../../src/backend/signInToken';
import { holdUntil } from './reviewKit';
import { kitWith } from './agentCheckToolsKit';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get modelAtOnce() { return 1; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const qa = (query: string) => ({ tool: 'search', what: 'qa', query });

it('tells the call in flight it was stopped and the later calls they were not started, then answers', async () => {
  let waiting = false;
  const prompts: string[] = [];
  const answer = { text: [[{ sentence: 'Stopped early.', absent: true }]], sources: [] };
  const extra = {
    words: () => new Set(['lock']),
    dealName: async () => 'Deal',
    questions: async () => {
      waiting = true;
      const signal = currentStopSignal()!;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  };
  const { kit } = kitWith(() => null, extra as never);
  const asked = {
    ...kit,
    askJson: async (ask: Ask) => {
      prompts.push(ask.prompt);
      return prompts.length === 1 ? { tool: [qa('a'), qa('b'), qa('c')] } : answer;
    },
  } as AgentKit;
  const chat = chatAgent(asked);
  const result = chat.answer({
    deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: '', history: '', must: {},
    runId: 'stoppable',
  });
  await holdUntil(() => waiting);
  expect(chat.stop('stoppable')).toBe(true);
  expect(await result).toMatchObject({ ok: true, value: { ending: 'stopped' } });
  expect(prompts).toHaveLength(2);
  const ledger = prompts[1];
  const lines = ledger.split('\n');
  expect(lines.filter((line) => line.trim().endsWith(STOPPED_TOOL))).toHaveLength(1);
  expect(ledger).not.toContain(`The tool failed: ${STOPPED_TOOL}`);
  expect(ledger).not.toContain(FAILED_TWICE);
  expect(ledger.split(NOT_STARTED_TOOL)).toHaveLength(3);
  expect(ledger.indexOf(NOT_STARTED_TOOL)).toBeGreaterThan(ledger.indexOf(STOPPED_TOOL));
});
