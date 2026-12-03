// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { citedRoom, fitTo, planCitedInsert } from '../../src/app/citedEditing';
import { TEXT_MAX } from '../../src/domain/importExport';

it('reuses the selected text’s space, including when the field already exceeds the limit', () => {
  const full = 'x'.repeat(TEXT_MAX);
  expect(citedRoom(full, '')).toBe(0);
  expect(citedRoom(full, 'xxx')).toBe(3);
  expect(citedRoom(full + 'xx', 'xxx')).toBe(1);
  expect(citedRoom(full + 'xx', 'x')).toBe(0);
});

it.each([
  ['See[1]!', 6, 'See[1]'],
  ['See[1]!', 5, 'See'],
  ['See[2]!', 5, 'See[2'],
  ['x e\u0301.', 3, 'x '],
  ['x e\u0301.', 4, 'x e\u0301'],
  ['e\u0301', 0, ''],
])('fits %s in %i code units without splitting a grapheme or citation', (text, room, words) => {
  expect(fitTo(text, room, 1)).toBe(words);
});

it('falls back to whole code points when the platform has no grapheme segmenter', () => {
  vi.stubGlobal('Intl', {});
  try {
    expect(fitTo('a😀b', 2, 0)).toBe('a');
    expect(fitTo('a😀b', 3, 0)).toBe('a😀');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('normalizes line endings before fitting and requests one trailing browser break', () => {
  expect(planCitedInsert('a\r\nb\rc\n\n', 7, 0)).toEqual({ words: 'a\nb\nc', trailingBreak: true });
  expect(planCitedInsert('a\r\nb', 2, 0)).toEqual({ words: 'a', trailingBreak: true });
  expect(planCitedInsert('\r\n\r', 2, 0)).toEqual({ words: '', trailingBreak: true });
});

it('omits absence markers when fitting a passage for insertion', () => {
  const passage = 'Unknown. [absent] Agreed. [1]';
  expect(fitTo(passage, 60, 1)).toBe('Unknown. Agreed. [1]');
  expect(fitTo(passage, 18, 1)).toBe('Unknown. Agreed. ');
});
