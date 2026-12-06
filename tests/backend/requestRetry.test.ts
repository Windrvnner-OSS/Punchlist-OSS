import { expect, it } from 'vitest';
import { busy } from '../../src/backend/requestRetry';

it.each([408, 429, 500, 503, 529])('classifies %i as busy', (status) => {
  expect(busy(status)).toBe(true);
});

it.each([undefined, 200, 400, 401, 403, 407, 409, 428, 430, 499])('does not classify %s as busy', (status) => {
  expect(busy(status)).toBe(false);
});
