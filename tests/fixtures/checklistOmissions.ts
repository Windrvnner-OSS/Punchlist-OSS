import type { LineRead } from '../../src/domain/listRead';
import { portfolioQuestions } from './portfolioQuestions';

export function checklistOmissions() {
  const questions = portfolioQuestions().slice(0, 2_000);
  const explicit = Array.from({ length: 240 }, (_, i) => `  ${i + 1}. Confirm closing condition  `);
  const unclassified = ['Legal\tCopy of agreement', 'Reference | path\\archive',
    ...Array.from({ length: 58 }, (_, i) => `* Verify disclosure ${i + 1}`)];
  const text = ['Diligence', ...questions, ...explicit, '', 'Follow-up', ...unclassified].join('\r\n');
  const classifications: LineRead[] = [
    { n: 1, k: 'section' },
    ...questions.map((_, i): LineRead => ({ n: i + 2, k: 'item' })),
    ...explicit.map((_, i): LineRead => ({ n: i + 2002, k: 'left' })),
    { n: 2243, k: 'section' },
  ];
  const left = [
    ...explicit.map((text, i) => ({ line: i + 2002, text })),
    ...unclassified.map((text, i) => ({ line: i + 2244, text })),
  ];
  return { text, classifications, left, questions, explicit, unclassified };
}
