// @vitest-environment node
import { expect, it } from 'vitest';
import { searchMatchParts } from '../../src/app/search';

it('returns matching spans in their original case, accents and spacing', () => {
  const text = ' Résumé   Due; RESUME\tdue!';
  expect(searchMatchParts(text, ' resume  DUE ')).toEqual([
    { text: ' ' }, { text: 'Résumé   Due', start: 1 }, { text: '; ' },
    { text: 'RESUME\tdue', start: 15 }, { text: '!' },
  ]);
});

it('leaves empty queries and hyphen-insensitive hits unbolded', () => {
  expect(searchMatchParts('Lock-up', '   ')).toEqual([{ text: 'Lock-up' }]);
  expect(searchMatchParts('Lock-up', 'lockup')).toEqual([{ text: 'Lock-up' }]);
});

it('keeps unmatched text between hits and after the last one in its original spelling', () => {
  expect(searchMatchParts('a É e!', 'e')).toEqual([
    { text: 'a ' }, { text: 'É', start: 2 }, { text: ' ' }, { text: 'e', start: 4 }, { text: '!' },
  ]);
  expect(searchMatchParts('Résumé', '')).toEqual([{ text: 'Résumé' }]);
});
