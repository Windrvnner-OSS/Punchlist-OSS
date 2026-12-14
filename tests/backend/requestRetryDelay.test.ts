import { expect, it } from 'vitest';
import { RETRY_AFTER_MAX_MS, retryDelay, withJitter } from '../../src/backend/requestRetryDelay';

const options = { firstMs: 1000 };
const longer = RETRY_AFTER_MAX_MS * 5;

it('caps a wait the provider names at a minute', () => {
  expect(retryDelay({ kind: 'busy', after: longer }, 0, options, () => 0.9)).toBe(RETRY_AFTER_MAX_MS);
});

it('uses a wait the provider names as an exact time, without the minute cap', () => {
  expect(retryDelay({ kind: 'busy', after: longer, exact: true }, 0, options, () => 0.9)).toBe(longer);
});

it('never jitters a wait the provider names', () => {
  expect(retryDelay({ kind: 'drop', after: 5000 }, 3, options, () => 1)).toBe(5000);
});

it('doubles its own wait per retry and shortens it by the shared random 0 to 25%', () => {
  expect(retryDelay({ kind: 'busy' }, 2, options, () => 1)).toBe(withJitter(4000, () => 1));
  expect(withJitter(4000, () => 1)).toBe(3000);
  expect(withJitter(4000, () => 0)).toBe(4000);
});
