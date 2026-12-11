// @vitest-environment node
// The chat agent's tool for adding pasted questions: offered only when the app supplies the check, handed the model's
// list as it gave it, and its result (counts, never the questions) reaches the model on its next turn.
import { expectFencedEvidence } from './fence';
import { expect, it } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, Ask } from '../../src/backend/agentKit';

const PASTE = Array.from({ length: 250 }, (_, k) => `Please confirm item ${k} of the lock-up schedule.`);

async function run(replies: object[], pasted?: string[], log: object[] | null = []) {
  const prompts: Ask[] = [];
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async (ask: Ask) => {
      prompts.push(ask);
      return replies[prompts.length - 1] ?? { text: [[{ sentence: 'Done.', absent: true }]], sources: [] };
    },
    records: () => [], folder: async () => ({ folders: [], near: [], docs: [] }), where: () => '',
    send: async () => ({ files: [], listing: '', got: [] }), words: () => new Set(),
    fit: async (text: string) => ({ text, sources: [] }),
    questions: async () => log, findings: async () => [], dealName: async () => 'Deal', rules: 'Rules.', now: () => 0,
  } as unknown as AgentKit;
  const answered = await chatAgent(kit).answer({
    deals: ['d1'], withDeal: false, model: 'standard', message: PASTE.join('\n'), about: '', history: '',
    must: { d1: [] }, ...(pasted ? { pasted } : {}),
  });
  return { prompts, answered };
}

it('checks the model\'s list against what the person wrote, exactly as given, and tells it the result', async () => {
  const given = [PASTE[0], `  ${PASTE[1]}  `, 'curly “quote”'];
  const { prompts, answered } = await run([{ tool: 'add_questions', questions: given }], [PASTE.join('\n')]);
  expect(prompts[1].prompt).toContain('accepted 1, refused 2 (entries 2, 3)');
  expect(prompts[1].prompt).not.toContain('curly');
  expect(answered.ok && answered.value.questions).toEqual([PASTE[0]]);
});

it('says how many of a batch the log already holds', async () => {
  const log = [{ id: 'q_1', n: 1, text: PASTE[0], askedBy: 'Counterparty' }];
  const { prompts, answered } = await run([{ tool: 'add_questions', questions: PASTE.slice(0, 3) }], [PASTE.join('\n')], log);
  expect(prompts[1].prompt).toMatch(/1 of them is already in the log/);
  expect(answered.ok && answered.value.questions).toEqual(PASTE.slice(0, 3));
});

it('offers the tool only where the app says what the person pasted', async () => {
  const withIt = await run([], [PASTE.join('\n')]);
  const without = await run([]);
  expect(withIt.prompts[0].system).toContain('add_questions');
  expect(without.prompts[0].system).not.toContain('add_questions');
  const refused = await run([{ tool: 'add_questions', questions: [PASTE[0]] }]);
  expect(refused.prompts[1].prompt).toContain('There is no tool');
  expectFencedEvidence(refused.prompts[1].prompt, 'add_questions');
  const unknown = await run([{ tool: 'nothing' }], [PASTE.join('\n')]);
  expect(unknown.prompts[1].prompt).toContain('"brief" or "add_questions", or answer');
  expect(withIt.answered.ok && withIt.answered.value.questions).toBeUndefined();
});

it('takes a paste of 250 questions in three calls and carries every text back with the answer', async () => {
  const calls = [PASTE.slice(0, 100), PASTE.slice(100, 200), PASTE.slice(200)]
    .map((questions) => ({ tool: 'add_questions', questions }));
  const { prompts, answered } = await run(calls, [PASTE.join('\n')]);
  expect(prompts).toHaveLength(4);
  expect(answered.ok && answered.value.questions).toEqual(PASTE);
});

it('does not acknowledge a pasted import when its duplicate log is unreadable', async () => {
  const pasted = [PASTE.join('\n')];
  const { answered } = await run([{ tool: 'add_questions', questions: [PASTE[0]] }], pasted, null);
  expect(answered).toMatchObject({ ok: false, error: { message: 'The Q&A log could not be read' } });
});

it('does not cite a question number from an unread log', async () => {
  const text = [[{ sentence: 'See q_01HZZZZZZZZZZZZZZZZ0000000 for the waiver.', absent: true }]];
  const { answered } = await run([{ text, sources: [] }], undefined, null);
  expect(answered).toMatchObject({ ok: false, error: { message: 'The Q&A log could not be read' } });
});
