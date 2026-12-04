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

it('builds an id part that never joins two names the rule keeps apart', () => {
  const marks = Array.from({ length: 0x63 }, (_, index) => String.fromCharCode(0x300 + index));
  const letters = [...'abcdefghijklmnopqrstuvwxyzαβγδεζηθικλμνξοπρστυφχψωиійў'];
  const clash = letters.flatMap((letter) => marks.map((mark) => `${letter}${mark}`))
    .flatMap((spelled) => letters.map((letter) => [spelled, letter]))
    .filter(([spelled, letter]) => {
      const joined = names.partyIdPart(spelled) === names.partyIdPart(letter);
      return joined && !names.namesMatch(spelled, letter);
    });
  expect(clash).toEqual([]);
  expect(names.partyIdPart(' Müller CAPITAL ')).toBe('muller capital');
  expect(names.partyIdPart('STRASSE Capital')).toBe(names.partyIdPart('Straße Capital'));
  expect(names.partyIdPart('ISTANBUL')).not.toBe(names.partyIdPart('ıstanbul'));
  expect(names.partyIdPart('Йота')).not.toBe(names.partyIdPart('Иота'));
});
