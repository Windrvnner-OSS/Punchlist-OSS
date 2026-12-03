// @vitest-environment node
import { expect, it } from 'vitest';
import { batchAsk, findAsk, inlineTools, nativeTools, toolSpecs } from '../../src/backend/agentPrompts';
import { checkPrompt, highlightsPrompt } from '../../src/backend/fencedPrompts';
import { fenced } from './fence';
import { ask, deal, doc, setup } from './reviewKit';

it.each([
  ['checklist findings', checkPrompt('these documents', [{ id: 'item', text: 'Check the margin' }], false)],
  ['document search', findAsk('these documents', 'margin', 'What is the margin?')],
  ['folder reading',
    batchAsk({ first: 1, last: 8, count: 200, label: 'Debt' }, 'margin', 'What changed?')],
  ['inline chat', inlineTools(8)],
  ['native chat', nativeTools()],
  ['answer tool', JSON.stringify(toolSpecs(8).find((tool) => tool.name === 'answer'))],
])('%s requires a quoted citation or absence for every sentence', (_name, prompt) => {
  expect(prompt).toMatch(/every sentence.*\[n\].*quote.*\[absent\]/i);
});

it('gives the cited-answer rule to the document reader', async () => {
  const document = doc(1, 'Credit Agreement.pdf');
  const s = setup(() => ({ text: 'No margin is given. [absent]' }), { d1: [document] });
  await deal(s.repo);
  await s.ai.answer(ask('What is the margin?', { docIds: [document.docId] }));
  expect(s.calls[0]?.system).toMatch(/every sentence.*\[n\].*quote.*\[absent\]/i);
});

it('omits source and absence markers from findings shown for highlights', () => {
  const finding = { id: 'f_1', title: 'Margin', workstream: 'Finance', body: ['It is 2%. [1] No cap. [absent]'] };
  expect(highlightsPrompt([finding])).toMatch(fenced('f_1 (Finance): Margin. It is 2%. No cap.'));
});
