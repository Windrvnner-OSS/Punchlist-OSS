// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { readDirect, type DirectRead } from '../../src/backend/directRead';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { put, tmp } from './docsKit';
import { wordWithComments } from './fixtures/zipOf';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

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

// #2275 row 59: an Office file's text is tokenized once, for the index and for its most used words together.
it('tokenizes an Office file\'s whole text once', () => {
  const dir = tmp();
  const file = put(dir, 'Review.docx', wordWithComments(2));
  const read: DirectRead = { textUnread: false };
  tokenized.length = 0;
  readDirect({ add: () => undefined }, 'deal', 'doc', 'Review.docx', file, read);
  expect(read.words).toContain('reviewmarker1');
  expect(tokenized.filter((text) => text.includes('Reviewmarker1'))).toHaveLength(1);
}, processTimeout);
