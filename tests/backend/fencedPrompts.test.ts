import { expect, it } from 'vitest';
import { remainingEvidencePrompt } from '../../src/backend/fencedPrompts';

it('gives the question and the remaining evidence as one plain request for the search to fence once', () => {
  expect(remainingEvidencePrompt('Is it insured?\nCheck the dates.', ['insurance report', 'policy schedule'])).toBe(
    'Is it insured?\nCheck the dates.\nWhat has been read does not settle it. Still needed:\n'
    + 'insurance report; policy schedule',
  );
});
