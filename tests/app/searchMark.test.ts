// @vitest-environment node
import { expect, it } from 'vitest';
import { searchMatchParts, searchMatchRanges } from '../../src/app/search';

it('finds original text bounds across case, accents and repeated whitespace', () => {
  const text = ' Résumé   Due; RESUME\tdue!';
  expect(searchMatchRanges(text, ' resume  DUE ')).toEqual([{ start: 1, end: 13 }, { start: 15, end: 25 }]);
});

it('leaves empty queries and hyphen-insensitive hits unbolded', () => {
  expect(searchMatchRanges('Lock-up', '   ')).toEqual([]);
  expect(searchMatchRanges('Lock-up', 'lockup')).toEqual([]);
});

it('keeps unmatched text between hits and after the last one in its original spelling', () => {
  expect(searchMatchParts('a É e!', 'e')).toEqual([
    { text: 'a ' }, { text: 'É', start: 2 }, { text: ' ' }, { text: 'e', start: 4 }, { text: '!' },
  ]);
  expect(searchMatchParts('Résumé', '')).toEqual([{ text: 'Résumé' }]);
});
