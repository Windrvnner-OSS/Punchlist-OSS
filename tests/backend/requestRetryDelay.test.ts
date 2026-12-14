import { expect, it } from 'vitest';
import { RETRY_AFTER_MAX_MS, retryDelay } from '../../src/backend/requestRetryDelay';

const options = { firstMs: 1000 };
const fiveMinutesMs = RETRY_AFTER_MAX_MS * 5;

it('caps a wait the provider names at a minute', () => {
  expect(retryDelay({ kind: 'busy', after: fiveMinutesMs }, 0, options, () => 0.9)).toBe(RETRY_AFTER_MAX_MS);
});

it('uses a wait the provider names as an exact time, without the minute cap', () => {
  expect(retryDelay({ kind: 'busy', after: fiveMinutesMs, exact: true }, 0, options, () => 0.9)).toBe(fiveMinutesMs);
});

it('never jitters a wait the provider names', () => {
  expect(retryDelay({ kind: 'drop', after: 5000 }, 3, options, () => 1)).toBe(5000);
});

it('doubles its own wait per retry and shortens it by the shared random 0 to 25%', () => {
  const waits = [0, 1, 2].map((retry) => retryDelay({ kind: 'busy' }, retry, options, () => 0));
  expect(waits).toEqual([1000, 2000, 4000]);
  expect(retryDelay({ kind: 'busy' }, 2, options, () => 1)).toBe(3000);
  expect(retryDelay({ kind: 'busy' }, 2, options, () => 0.5)).toBe(3500);
});

it('applies the connector\'s busy cap to its own wait but not to a drop', () => {
  expect(retryDelay({ kind: 'busy' }, 2, { firstMs: 1000, busyCapMs: 1500 }, () => 0)).toBe(1500);
  expect(retryDelay({ kind: 'drop' }, 2, { firstMs: 1000, busyCapMs: 1500 }, () => 0)).toBe(4000);
});
