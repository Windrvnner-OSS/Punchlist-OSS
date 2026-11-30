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
  it('needs every typed word to start a word, in any order', () => {
    expect(wordStartMatcher('  CAT  lo ')('location of the cat')).toBe(true);
    expect(wordStartMatcher('cat dog')('location of the cat')).toBe(false);
  });
  it('finds names written in camel case and ampersand abbreviations with a plural', () => {
    expect(wordStartMatcher('nextera')('NextEra Energy')).toBe(true);
    expect(wordStartMatcher('jpmorgan')('JPMorgan Chase')).toBe(true);
    expect(wordStartMatcher('100mw')('100MW plant')).toBe(true);
    expect(wordStartMatcher('t&c')('T&Cs apply')).toBe(true);
  });
  it('splits at breaks and keeps letters of any alphabet', () => {
    expect(wordStartMatcher('o&m')('The O&M plan')).toBe(true);
    expect(wordStartMatcher('rés')('Résumé')).toBe(true);
    expect(wordStartMatcher('res')('Résumé')).toBe(false);
    expect(wordStartMatcher('q12')('Q12 Provide the model')).toBe(true);
    expect(wordStartMatcher('(a')('apple')).toBe(true);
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
    const texts = Array.from({ length: 3000 }, (_, i) => `Question ${i} ${body}`);
    const started = performance.now();
    const found = texts.filter(wordStartMatcher('offtake contrac 2999'));
    expect(found).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
