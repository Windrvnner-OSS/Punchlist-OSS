import { expect, it } from 'vitest';
import { decodeSuggested } from '../../src/domain/suggested';

it('decodes one exact suggestion fact and accepts a dismissal without text', () => {
  const pair = { answer: 'a1', question: 'q1' };
  const proposal = { ...pair, text: ' Exact wording?\n', proposed: true };
  const verdict = { ...pair, text: proposal.text, verdict: { verdict: 'partly', why: 'Partial support.' } };
  expect(decodeSuggested(proposal)).toEqual(proposal);
  expect(decodeSuggested({ ...proposal, order: 2 })).toEqual({ ...proposal, order: 2 });
  expect(decodeSuggested(verdict)).toEqual(verdict);
  expect(decodeSuggested({ ...pair, putAway: true })).toEqual({ ...pair, putAway: true });
  for (const bad of [
    pair,
    { ...pair, proposed: true },
    { ...proposal, putAway: true },
    { ...proposal, order: -1 },
    { ...verdict, order: 2 },
    { ...verdict, verdict: { verdict: 'unknown', why: '' } },
    { ...pair, putAway: false },
  ]) {
    expect(decodeSuggested(bad)).toBeNull();
  }
});
