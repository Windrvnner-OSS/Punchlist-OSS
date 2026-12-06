import { describe, expect, it } from 'vitest';
import { foldWhitespace, oneLine } from '../../src/domain/whitespace';

describe('whitespace folding', () => {
  it.each([
    { input: ' \tCafé\u00a0\r\nA  B\t', folded: ' Café A B ', line: 'Café A B' },
    { input: '\r\n\t\u00a0 ', folded: ' ', line: '' },
    { input: '', folded: '', line: '' },
    { input: 'Café—A, B?!', folded: 'Café—A, B?!', line: 'Café—A, B?!' },
  ])('folds $input with and without edge spaces', ({ input, folded, line }) => {
    expect(foldWhitespace(input)).toBe(folded);
    expect(oneLine(input)).toBe(line);
  });
});
