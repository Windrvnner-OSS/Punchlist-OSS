import { expect, it } from 'vitest';
import { tagDigits } from '../../src/backend/lenient';

it.each([
  ['E1234567', '1234567'],
  ['E1234567extra', '1234567'],
  ['[e #0001234567]', '1234567'],
  ['9007199254740993', '9007199254740993'],
  ['E9007199254740993: Earlier finding', '9007199254740993'],
  ['E' + '9'.repeat(400), '9'.repeat(400)],
  [1e21, '1000000000000000000000'],
])('reads %s as exact decimal text', (input, digits) => {
  expect(tagDigits(input, 'E')).toBe(digits);
});

it.each([
  ['E1_extra', '1'],
  ['E1.2', '1'],
  ['E3,4', '3'],
  ['E3extra', '3'],
  ['E3.2', '3'],
  ['E3. 2024 accounts', '3'],
  ['E3é', '3'],
  ['E3–E4', '3'],
  ['E3/4', '3'],
  ['E3 to E4', '3'],
  ['E 12 3', '12'],
  ['E3 2024', '3'],
  ['第3項', '3'],
])('preserves the original short-tag match for %s', (input, digits) => {
  expect(tagDigits(input, 'E')).toBe(digits);
});

it.each(['3,4', '1234567 accounts.pdf', 'See E1234567', 'X1234567'])(
  'does not read %s as an E tag',
  (input) => {
    expect(tagDigits(input, 'E')).toBeNull();
  },
);
