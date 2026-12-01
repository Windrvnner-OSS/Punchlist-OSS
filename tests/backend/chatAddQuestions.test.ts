// @vitest-environment node
// The chat agent's tool for adding pasted questions: offered only when the app supplies the check, handed the model's
// list as it gave it, and its result (counts, never the questions) reaches the model on its next turn.
import { expect, it, vi } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, Ask } from '../../src/backend/agentKit';

const PASTE = Array.from({ length: 250 }, (_, k) => `Please confirm item ${k} of the lock-up schedule.`);

async function run(replies: object[], addQuestions?: (input: unknown) => string) {
  const prompts: Ask[] = [];
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async (ask: Ask) => {
      prompts.push(ask);
      return replies[prompts.length - 1] ?? { text: 'Done.', sources: [] };
    },
    records: () => [], folder: async () => ({ folders: [], near: [], docs: [] }), where: () => '',
    send: async () => ({ files: [], listing: '', got: [] }), words: () => new Set(),
    fit: (text: string) => ({ text, sources: [] }),
    questions: async () => [], findings: async () => [], dealName: async () => 'Deal', rules: 'Rules.', now: () => 0,
  } as unknown as AgentKit;
  const answered = await chatAgent(kit).answer({
    deals: ['d1'], withDeal: false, model: 'standard', message: PASTE.join('\n'), about: '', history: '',
    must: { d1: [] }, ...(addQuestions ? { addQuestions } : {}),
  });
  return { prompts, answered };
}

it('hands the tool the model\'s list exactly as given, and shows the model the result on its next turn', async () => {
  const given = [PASTE[0], `  ${PASTE[1]}  `, 'curly “quote”'];
  const add = vi.fn(() => 'This batch: accepted 1, refused 2. 1 are held in all.');
  const { prompts, answered } = await run([{ tool: 'add_questions', questions: given }], add);
  expect(add).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith(expect.objectContaining({ questions: given }));
  expect(prompts[1].prompt).toContain('accepted 1, refused 2');
  expect(answered.ok).toBe(true);
});

it('offers the tool only when the app can check and add', async () => {
  const withIt = await run([], () => '');
  const without = await run([]);
  expect(withIt.prompts[0].system).toContain('add_questions');
  expect(without.prompts[0].system).not.toContain('add_questions');
  const refused = await run([{ tool: 'add_questions', questions: [PASTE[0]] }]);
  expect(refused.prompts[1].prompt).toContain('There is no tool "add_questions"');
  const unknown = await run([{ tool: 'nothing' }], () => '');
  expect(unknown.prompts[1].prompt).toContain('"brief" or "add_questions", or answer');
});

it('takes three calls for a paste of 250 questions without using the turn limit up', async () => {
  const add = vi.fn(() => 'ok');
  const calls = [PASTE.slice(0, 100), PASTE.slice(100, 200), PASTE.slice(200)]
    .map((questions) => ({ tool: 'add_questions', questions }));
  const { prompts } = await run(calls, add);
  expect(add).toHaveBeenCalledTimes(3);
  expect(prompts).toHaveLength(4);
});
