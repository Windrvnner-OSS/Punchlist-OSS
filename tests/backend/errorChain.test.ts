import { expect, it } from 'vitest';
import { chained } from '../../src/domain/errors';
import { errorText } from '../../src/domain/result';
import { combineErrors } from '../../src/backend/sharedSavePlacement';

it('renders tags on each nested cause and aggregate member', () => {
  const tagged = (provider: string, model: string, message: string) =>
    Object.assign(new Error(message), { provider, model });
  const first = tagged('First provider', 'first-model', 'First exact text');
  const second = chained('Read-back failed', tagged('Second provider', 'second-model', 'Second exact text'));
  expect(errorText(combineErrors('Placement failed', first, second))).toBe(
    'Placement failed: Both failures | First provider (first-model): First exact text | ' +
    'Second provider (second-model): Read-back failed: Second exact text',
  );
});

it('keeps a distinct provider and model on a nested cause even when both messages match', () => {
  const cause = Object.assign(new Error('Exact text'), { provider: 'Inner', model: 'inner-model' });
  const wrapper = Object.assign(new Error('Exact text', { cause }), { provider: 'Outer', model: 'outer-model' });
  expect(errorText(wrapper)).toBe('Outer (outer-model): Exact text: Inner (inner-model): Exact text');
});
