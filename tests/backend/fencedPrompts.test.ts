import { expect, it } from 'vitest';
import { asRecord } from '../../src/backend/documentData';
import {
  priorResponses, remainingEvidencePrompt, spreadsheetLayoutPrompt, trackedChangesPrompt,
} from '../../src/backend/fencedPrompts';

it('gives the question and the remaining evidence as one plain request for the search to fence once', () => {
  expect(remainingEvidencePrompt('Is it insured?\nCheck the dates.', ['insurance report', 'policy schedule'])).toBe(
    'Is it insured?\nCheck the dates.\nWhat has been read does not settle it. Still needed:\n'
    + 'insurance report; policy schedule',
  );
});

it('trims the one-line quotations of earlier questions and responses', () => {
  const prompt = priorResponses([{
    id: 'q_example', text: ' \tWhat\u00a0changed?\r\n', response: '\tCafé\r\nopened.  ', by: '', ai: false,
  }]);

  expect(prompt).toContain(asRecord('q_example', '“What changed?”\nResponse: “Café opened.”'));
});

it('keeps the folded edge spaces of worksheet cells in the layout prompt', () => {
  const sheet = { name: 'Q&A', first: 2, rows: [['\tCafé\u00a0A\r\n', 'B']] };
  const prompt = spreadsheetLayoutPrompt('log.xlsx', [sheet], []);

  expect(prompt).toContain('Sheet "Q&A":\n2:  Café A  | B\n');
});

it('keeps quoted comments as written while putting tracked text on one line', () => {
  const prompt = trackedChangesPrompt('d_example', [{
    before: ' \tCafé\u00a0A\r\n',
    after: ' \tCafé\u00a0B\r\n',
    changes: [{ kind: 'comment', text: '\tRead\u00a0it  ', by: '', at: '' }],
  }], 1, true);

  expect(prompt).toContain('was: "Café A" / now: "Café B" (comment "\tRead\u00a0it  ")');
});
