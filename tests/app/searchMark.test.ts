// @vitest-environment node
import { expect, it } from 'vitest';
import { foldSearchCharacter } from '../../src/app/search';

it('folds an original search character while keeping the space between words', () => {
  expect(foldSearchCharacter('É', '')).toBe('e');
  expect(foldSearchCharacter('\u0301', 'e')).toBe('');
  expect(foldSearchCharacter('\t', 'resume')).toBe(' ');
  expect(foldSearchCharacter(' ', '')).toBe('');
  expect(foldSearchCharacter('\t', 'resume ')).toBe('');
  expect(foldSearchCharacter('-', 'lock')).toBe('-');
});
