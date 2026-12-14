// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { WordTally } from '../../src/backend/wordIndex';
import { control } from '../../src/control';

const tokenized: string[] = [];
vi.mock('../../src/domain/words', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/domain/words')>();
  return {
    ...real,
    indexWords: (text: string, filler?: Set<string>) => {
      tokenized.push(text);
      return real.indexWords(text, filler);
    },
  };
});

// #2275: once the title is full, the text it would be taken from is not tokenized again.
it('does not tokenize the title text of a tally whose title is already full', () => {
  const tally = new WordTally();
  const full = Array.from({ length: control.limits.titleWords }, (_, k) => `titleword${k}`).join(' ');
  tally.add('body words here', full);
  tokenized.length = 0;
  tally.add('more body words', 'a later first text');
  expect(tokenized).toEqual(['more body words']);
});
