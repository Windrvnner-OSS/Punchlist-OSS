// @vitest-environment node
import { expect, it } from 'vitest';
import { foldSearchCharacter } from '../../src/app/search';

it('folds an original search character while keeping the space between words', () => {
  expect(foldSearchCharacter('É')).toBe('e');
  expect(foldSearchCharacter('\u0301')).toBe('');
  expect(foldSearchCharacter('\t')).toBe(' ');
  expect(foldSearchCharacter('-')).toBe('-');
});
