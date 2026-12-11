import { expect, it } from 'vitest';
import { tagDigits } from '../../src/backend/lenient';

it.each([
  ['E1234567', '1234567'],
  ['[e #0001234567]', '1234567'],
  ['9007199254740993', '9007199254740993'],
  ['E9007199254740993: Earlier finding', '9007199254740993'],
  ['E' + '9'.repeat(400), '9'.repeat(400)],
  [1e21, '1000000000000000000000'],
])('reads %s as exact decimal text', (input, digits) => {
  expect(tagDigits(input, 'E')).toBe(digits);
});

it.each([
  'E1234567extra', 'E1_extra', 'E1.2', '1234567 accounts.pdf', 'See E1234567', 'X1234567',
  '第3項', 'E3é', 'E3–E4', 'E3/4',
])(
  'does not read %s as an E tag',
  (input) => {
    expect(tagDigits(input, 'E')).toBeNull();
  },
);
