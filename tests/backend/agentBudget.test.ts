import { expect, test } from 'vitest';
import { RequestCount } from '../../src/backend/agentBudget';

test('counts every unreported turn until the service supplies a measurement', () => {
  const count = new RequestCount(100);
  for (let turn = 0; turn < 25; turn++) count.record(10);
  expect(count.next(50)).toBe(400);
  count.record(50, 380);
  expect(count.next(50)).toBe(430);
  count.reset();
  expect(count.next(50)).toBe(50);
});
