import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import * as names from '../../src/domain/names';

vi.setConfig(processDeadlines('testTimeout'));

it('folds case and accents only on trimmed names', () => {
  const { namesMatch } = names;
  expect(namesMatch('  MÜLLER  ', 'Muller')).toBe(true);
  expect(namesMatch('ＭÜLLER', 'Muller')).toBe(false);
  expect(namesMatch('Straße Ø Ł Æ Œ', 'STRASSE O L AE OE')).toBe(false);
  expect(namesMatch('Lender  A', 'Lender A')).toBe(false);
  expect(namesMatch('Acme.', 'Acme')).toBe(false);
  expect(namesMatch('   ', '')).toBe(true);
});

it('folds Latin-1 identically when it appears in a mixed-script name', () => {
  for (let code = 0; code <= 0xff; code++) {
    const latin = `${String.fromCharCode(code)} É`;
    expect(names.comparisonKey(latin)).toBe(names.comparisonKey(`Ж ${latin}`).slice(2));
  }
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
  expect(names.partyIdPart('STRAẞE Capital')).toBe('straße capital');
  expect(names.partyIdPart('STRASSE Capital')).not.toBe(names.partyIdPart('Straße Capital'));
  expect(names.partyIdPart('Oﬀshore Capital')).not.toBe(names.partyIdPart('Offshore Capital'));
  expect(names.partyIdPart('ISTANBUL')).not.toBe(names.partyIdPart('ıstanbul'));
  expect(names.partyIdPart('Йота')).not.toBe(names.partyIdPart('Иота'));
});

it('only groups matching code points under the same party id part', () => {
  const firstByPart = new Map<string, string>();
  for (let codePoint = 32; codePoint <= 0x33ff; codePoint++) {
    const name = String.fromCodePoint(codePoint);
    const part = names.partyIdPart(name);
    const first = firstByPart.get(part);
    if (first === undefined) {
      firstByPart.set(part, name);
    } else {
      expect(names.namesMatch(first, name), `Party id part joins "${first}" and "${name}"`).toBe(true);
    }
  }
});

it('recognizes signed-in spelling variants and requires both names', () => {
  expect(names.samePerson('Ann', 'ann')).toBe(true);
  expect(names.samePerson('Ann', 'ÁNN')).toBe(true);
  expect(names.samePerson('Ann Lee', 'Ann  Lee')).toBe(false);
  expect(names.samePerson(undefined, undefined)).toBe(false);
  expect(names.samePerson('Ann', undefined)).toBe(false);
  expect(names.samePerson(undefined, 'Ann')).toBe(false);
});

it.each([
  ['Arc-West', 'Arc－West'],
  ['Arc West', 'Arc West'],
  ['ArcWest', 'Arc­West'],
  ['Tranche ¼', 'Tranche 1⁄4'],
  ['दिन', 'दन'],
  ['ヒカリ', 'ひかり'],
  ['Arc;West', 'Arc;West'],
])('keeps distinct separators distinguishable in names, groups and IDs (%j vs %j)', (first, second) => {
  expect(names.namesMatch(first, second)).toBe(false);
  expect(names.partyIdPart(first)).not.toBe(names.partyIdPart(second));
  const canon = names.nameCanon([first, second]);
  expect(canon(first)).toBe(first);
  expect(canon(second)).toBe(second);
});

it.each([
  ['سأل', 'سال', false],
  ['سئل', 'سيل', false],
  ['가ㄱ', '각', false],
  ['เก', 'กเ', false],
  ['ເງ', 'ງເ', false],
])('compares the written letters for %j and %j (%j)', (first, second, equal) => {
  expect(names.namesMatch(first, second)).toBe(equal);
  expect(names.namesMatch(second, first)).toBe(equal);
});

it('groups by equality even when display collation ties with a different spelling', () => {
  const canon = names.nameCanon(['STRASSE', 'Straße', 'straẞe', 'Stráße']);
  expect(canon('strasse')).toBe('STRASSE');
  expect(canon('STRAẞE')).toBe('Straße');
});

it('ignores Greek sigma case and Cyrillic stress without merging distinct letters', () => {
  expect(names.namesMatch('ΟΣ', 'οσ')).toBe(true);
  expect(names.namesMatch('ΟΣ', 'ος')).toBe(true);
  expect(names.namesMatch('за́мок', 'замок')).toBe(true);
  expect(names.namesMatch('Йота', 'Иота')).toBe(false);
  expect(names.namesMatch('Ѓ', 'Г')).toBe(false);
  expect(names.namesMatch('Г\u0301', 'Ѓ')).toBe(true);
});
