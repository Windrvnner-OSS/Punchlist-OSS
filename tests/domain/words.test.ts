// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { indexWords, tokens, fold, wordStartMatcher } from '../../src/domain/words';

describe('the words the search index keeps, shared by the app and the backend (#1218)', () => {
  it('keeps numbers and words of any length, as the index does', () => {
    expect(indexWords('EPC DSCR O&M 2027 Q3 B2')).toEqual(['epc', 'dscr', 'om', '2027', 'q3', 'b2']);
  });
  it('leaves out the index filler (the control file’s list), and folds a plural into its singular', () => {
    expect(indexWords('The agreements and the policies of the sponsor')).toEqual(['agreement', 'policy', 'sponsor']);
  });
  it('splits a name as the index splits it', () => {
    expect(tokens('Power-Purchase-Agreement_executed')).toEqual(['power', 'purchase', 'agreement', 'executed']);
    expect(fold('agreements')).toBe('agreement');
  });
});

describe('tokens split on letters and numbers alone, as the search index does (#1379)', () => {
  it('ends a word at a combining mark, while a composed letter stays in its word', () => {
    expect(tokens('cafe\u0301')).toEqual(['cafe']);
    expect(tokens('caf\u00e9')).toEqual(['caf\u00e9']);
    expect(tokens('दिन')).toEqual(['द', 'न']);
  });
});

describe('a typed search matches the start of words', () => {
  it('finds a partly typed word but not one inside a word', () => {
    expect(wordStartMatcher('contrac')('Signed contract')).toBe(true);
    expect(wordStartMatcher('cat')('The location')).toBe(false);
    expect(wordStartMatcher('cat')('Cat food')).toBe(true);
  });
  it.each([
    ['  power purchase ', 'An executed Power Purchase Agreement', true],
    ['power purchase', 'The purchase of power', false],
    ['power purchase', 'The power sale and purchase agreement', false],
    ['pow purchase', 'The power purchase agreement', false],
    ['lock up', 'a Lock Up ratio', true],
    ['lock up', 'Lock-up ratio', false],
    ['lock up', 'Lock  up ratio', false],
    ['lock up', 'Lock up ratio', false],
    ['lock-up', 'Lock－up ratio', false],
    ['o&m', 'The O&M plan', true],
    ['o&m', 'The O & M plan', false],
    ['t&cs', 'The T&Cs apply', true],
    ['t&cs', 'The T＆Cs apply', false],
    ['arc;west', 'Arc;West', false],
    ['(a', 'apple', false],
    ['(a', 'An (apple) orchard', true],
    ['a.', 'An A-side contract', false],
    ['a.', 'An A. contract', true],
  ])('matches %j in %j with literal separators (%j)', (query, text, expected) => {
    expect(wordStartMatcher(query)(text)).toBe(expected);
  });
  it.each([
    ['cedarbay', 'CedarBay Energy', true],
    ['larkspring', 'LarkSpring Credit', true],
    ['100mw', '100MW plant', true],
    ['resume', 'Résumé', true],
    ['resume', 'Résumé', true],
    ['STRASSE', 'Die Straße endet hier', false],
    ['stras', 'Die Straße endet hier', false],
    ['oresund stras', 'The Øresund Straße closes', false],
    ['øresund straß', 'The Øresund Straße closes', true],
    ['δεν', 'Η Δενδροφυτεία', true],
    ['ΟΣ', 'ΟΣΤΑ', true],
    ['замок', 'Старинный за́мок', true],
    ['φυτ', 'Η Δενδροφυτεία', false],
    ['เ', 'เกณฑ์', true],
    ['ເ', 'ເງື່ອນໄຂ', true],
    ['q12', 'Q12 Provide the model', true],
    ['cat', 'The 𐐀cat', false],
    ['cat', 'The 𐐀 cat', true],
    ['𐐨cat', 'The 𐐀cat', true],
    ['दिन', 'The दन', false],
    ['cafe', 'An écafe', false],
  ])('compares letters under the name rule at real word starts (%j in %j, %j)', (query, text, expected) => {
    expect(wordStartMatcher(query)(text)).toBe(expected);
  });
  describe.each([
    ['سأل', 'سال', false],
    ['سئل', 'سيل', false],
    ['가ㄱ', '각', false],
    ['เก', 'กเ', false],
    ['ເງ', 'ງເ', false],
  ])('uses name equality for %j and %j (%j)', (first, second, equal) => {
    it('compares a complete phrase word', () => {
      expect(wordStartMatcher(`${first} capital`)(`The ${second} capital schedule`)).toBe(equal);
      expect(wordStartMatcher(`${second} capital`)(`The ${first} capital schedule`)).toBe(equal);
    });
    it('compares a final phrase word', () => {
      expect(wordStartMatcher(`Lender ${first}`)(`The lender ${second} signed`)).toBe(equal);
      expect(wordStartMatcher(`Lender ${second}`)(`The lender ${first} signed`)).toBe(equal);
    });
  });

  it('gives each typed text its own answer when searches alternate', () => {
    const foo = wordStartMatcher('foo');
    const bar = wordStartMatcher('bar');
    const again = wordStartMatcher('foo');
    expect([foo('foo x'), bar('foo x'), again('foo x'), foo('bar')]).toEqual([true, false, true, false]);
  });
  it('keeps everything for a blank box and matches nothing for punctuation alone', () => {
    expect(wordStartMatcher('')('anything')).toBe(true);
    expect(wordStartMatcher('   ')('anything')).toBe(true);
    expect(wordStartMatcher(' -- ')('anything-goes')).toBe(false);
    expect(wordStartMatcher('&')('R&D')).toBe(false);
  });
  it('filters 3,000 long texts at once without a noticeable wait', () => {
    const body = 'location of the offtake contract '.repeat(60);
    const texts = Array.from({ length: 3000 }, (_, i) => `${body}Offtake contract ${i} for the lender`);
    const started = performance.now();
    const found = texts.filter(wordStartMatcher('offtake contract 2999'));
    expect(found).toEqual([`${body}Offtake contract 2999 for the lender`]);
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it('filters 3,000 accented long texts with the same wait bound', () => {
    const body = 'Répartition de la réserve du projet pour le prêteur. '.repeat(60);
    const texts = Array.from({ length: 3000 }, (_, i) => `${body}Dépôt de garantie ${i}`);
    const started = performance.now();
    const found = texts.filter(wordStartMatcher('depot de garantie 2999'));
    expect(found).toEqual([`${body}Dépôt de garantie 2999`]);
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it('rejects a nonmatch in a long unbroken CJK word without rescanning growing prefixes', () => {
    const match = wordStartMatcher('風力');
    const text = '海'.repeat(32000) + '風力';
    const started = performance.now();
    for (let pass = 0; pass < 4; pass++) expect(match(text)).toBe(false);
    expect(performance.now() - started).toBeLessThan(400);
    expect(wordStartMatcher('海'.repeat(32000) + '風')(text)).toBe(true);
  });

});
