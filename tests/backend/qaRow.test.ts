import { expect, it } from 'vitest';
import { qaRow, qaText } from '../../src/backend/qaRow';
import { qid } from './reviewKit';

// #1555: a model is shown the question and the response as the log holds them; ranking still uses folded words.
const text = 'Confirm the ratio.\n\nList each  covenant:\n  - leverage';
const response = 'First paragraph.\n\nSecond  paragraph,\twith spacing.';
const row = { id: qid(9), n: 9, status: 'open' as const, text, response };

it('shows the question and response with their own line breaks and spacing', () => {
  const shown = qaRow(row);
  expect(shown).toContain(`Question: ${text}\n`);
  expect(shown).toContain(`: ${response}\nEND DOCUMENT TEXT ${qid(9)}`);
});

it('still ranks a row by its words folded to single spaces', () => {
  expect(qaText(row)).toContain('Confirm the ratio. List each covenant: - leverage');
});
