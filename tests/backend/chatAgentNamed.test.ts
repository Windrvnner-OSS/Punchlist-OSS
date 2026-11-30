// @vitest-environment node
// A chat answer reports the question ids its text names, as the model wrote them, while the text itself shows their
// numbers (#1571): what a draft reads to find the earlier responses a model picked.
import { expect, it } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit } from '../../src/backend/agentKit';

const id = (k: number) => `q_0000000000000000000000000${k}`;
const ROWS = [1, 2].map((n) => ({
  id: id(n), dealId: 'd1', n, text: `Item ${n}?`, response: `R${n}`, status: 'answered',
}));

async function answerWith(text: string) {
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async () => ({ text, sources: [] }),
    records: () => [],
    where: () => '',
    fit: (text: string) => ({ text, sources: [] }),
    send: async () => ({ files: [], listing: '', got: [] }),
    words: () => new Set<string>(),
    questions: async () => ROWS,
    dealName: async () => 'Deal',
    rules: 'Rules.',
    now: () => 0,
  } as unknown as AgentKit;
  const asked = { deals: ['d1'], withDeal: false, model: 'fast', message: 'Which?', about: '', history: '', must: {} };
  const result = await chatAgent(kit).answer(asked);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

it('lists each question id the answer names once, in order, and still shows their numbers', async () => {
  const answered = await answerWith(`${id(2)}\n${id(1)}\n${id(2)}`);
  expect(answered.named).toEqual([id(2), id(1)]);
  expect(answered.text).toBe('Q2\nQ1\nQ2');
});

it('lists none when the answer names no question', async () => {
  expect((await answerWith('None.')).named).toEqual([]);
});
