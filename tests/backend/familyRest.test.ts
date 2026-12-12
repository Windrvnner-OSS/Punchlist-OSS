import { expect, it } from 'vitest';
import { familyRest } from '../../src/backend/familyRest';

it('rests after a failure, doubles the rest for each failure in a row, and clears on success', () => {
  let clock = 0;
  const rest = familyRest(() => 1000, () => clock);
  expect(rest.resting('d1')).toBe(false);
  rest.failed('d1');
  expect(rest.resting('d1')).toBe(true);
  clock = 1000;
  expect(rest.resting('d1')).toBe(false);
  rest.failed('d1');
  clock = 2999;
  expect(rest.resting('d1')).toBe(true);
  clock = 3000;
  expect(rest.resting('d1')).toBe(false);
  rest.succeeded('d1');
  rest.failed('d1');
  clock = 4000;
  expect(rest.resting('d1')).toBe(false);
  expect(rest.resting('d2')).toBe(false);
});

it('stops doubling after five doublings', () => {
  let clock = 0;
  const rest = familyRest(() => 1000, () => clock);
  for (let failure = 0; failure < 10; failure++) {
    clock += 1_000_000;
    rest.failed('d1');
  }
  clock += 31_999;
  expect(rest.resting('d1')).toBe(true);
  clock += 1;
  expect(rest.resting('d1')).toBe(false);
});

it('does not lengthen the rest while the service is unreachable', () => {
  let clock = 0;
  const rest = familyRest(() => 1000, () => clock);
  for (let outage = 0; outage < 6; outage++) rest.failed('d1', true);
  clock = 1000;
  expect(rest.resting('d1')).toBe(false);
  rest.failed('d1');
  clock = 2000;
  expect(rest.resting('d1')).toBe(false);
  clock = 2999;
  rest.failed('d1');
  clock += 1999;
  expect(rest.resting('d1')).toBe(true);
});

it('sets no rest when the failure came from a stop', () => {
  const rest = familyRest(() => 1000, () => 0);
  rest.failed('d1', false, true);
  expect(rest.resting('d1')).toBe(false);
  rest.failed('d1', true, true);
  expect(rest.resting('d1')).toBe(false);
});
