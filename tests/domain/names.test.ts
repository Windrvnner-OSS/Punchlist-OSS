import { expect, it } from 'vitest';
import * as names from '../../src/domain/names';

it('uses the base collator on trimmed names while retaining inner spaces and punctuation', () => {
  const { namesMatch } = names;
  expect(namesMatch('  ＭÜLLER  ', 'Muller')).toBe(true);
  expect(namesMatch('Straße Ø Ł Æ Œ', 'STRASSE O L AE OE')).toBe(true);
  expect(namesMatch('Lender  A', 'Lender A')).toBe(false);
  expect(namesMatch('Acme.', 'Acme')).toBe(false);
  expect(namesMatch('   ', '')).toBe(true);
});

it('returns the same existing canonical spellings after shuffling over 2,000 names', () => {
  const spellings = ['Müller', 'Muller', 'MULLER', 'Légal', 'legal', 'LEGAL'];
  const input = Array.from({ length: 2_100 }, (_, index) => `${spellings[index % 6]} ${index % 175}`);
  input.push(' Lender A ', 'Lender  A', 'Acme', 'Acme.', '', '  ');
  const shuffled = input.map((_, index) => input[(index * 37) % input.length]);
  const canonical = names.nameCanon(input);
  const fromShuffled = names.nameCanon(shuffled);
  expect(input.map(fromShuffled)).toEqual(input.map(canonical));
  expect(canonical('Müller 0')).toBe('MULLER 0');
  expect(canonical('legal 1')).toBe('LEGAL 1');
  expect(input.map(canonical).every((name) => input.some((value) => value.trim() === name))).toBe(true);
  expect(input.slice(-6).map(canonical)).toEqual(['Lender A', 'Lender  A', 'Acme', 'Acme.', '', '']);
});
