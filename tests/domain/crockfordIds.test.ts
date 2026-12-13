import { expect, it } from 'vitest';
import { derivedId } from '../../src/domain/derivedId';
import { findingIdFor } from '../../src/backend/rounds';

/** #2275: both fixed-id makers share one Crockford encoder, and the ids they already made do not change */
it('keeps the derived ids that were already made', () => {
  expect(derivedId('q', ['alpha', 'beta'])).toBe('q_85HR6GVJF06R3WNFCVS7KTFSAR');
  expect(derivedId('i', ['x'])).toBe('i_5NRHCGNQ4TR480B2FJMZQB1JYQ');
});

it('keeps the finding ids that were already made, with a first character of 0 to 7', () => {
  expect(findingIdFor('d1', 'abc', 'item1')).toBe('f_63AF1RHJPTZWKTECFGVMME92J4');
  expect(findingIdFor('d2', 'zz', 'i9')).toBe('f_56B92F3AB375QHZR0N0YP5NAYC');
});
