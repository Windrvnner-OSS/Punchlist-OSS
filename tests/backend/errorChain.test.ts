import { expect, it } from 'vitest';
import { chained } from '../../src/domain/errors';
import { errorChainText } from '../../src/domain/result';
import { combineErrors } from '../../src/backend/sharedSavePlacement';

it('renders tags on each nested cause and aggregate member', () => {
  const tagged = (provider: string, model: string, message: string) =>
    Object.assign(new Error(message), { provider, model });
  const first = tagged('First provider', 'first-model', 'First exact text');
  const second = chained('Read-back failed', tagged('Second provider', 'second-model', 'Second exact text'));
  expect(errorChainText(combineErrors('Placement failed', first, second))).toBe(
    'Placement failed: Both failures: First provider (first-model): First exact text: Read-back failed: ' +
    'Second provider (second-model): Second exact text',
  );
});
