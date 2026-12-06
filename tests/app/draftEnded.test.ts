import { expect, it } from 'vitest';
import { DRAFT_ENDED, endedError } from '../../src/app/draftEnded';

it('shows the latest refusal over an earlier error, an earlier error over nothing, and the ended session last', () => {
  expect(endedError('The disk is full', 'The folder cannot be reached'))
    .toBe('The draft could not be saved: The folder cannot be reached');
  expect(endedError('The service did not answer', undefined)).toBe('The service did not answer');
  expect(endedError(undefined, undefined)).toBe(DRAFT_ENDED);
});
