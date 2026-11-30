// @vitest-environment node
// Editing the control file's `limits.titleWords` changes how many words of a first page make a document's title.
import { expect, it, vi } from 'vitest';
import { countWords } from '../../src/backend/wordIndex';

const setting = vi.hoisted(() => ({ titleWords: 40 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get titleWords() { return setting.titleWords; } };
  return { ...actual, control: { ...actual.control, limits } };
});

/** 300 different words, as a first page of a long agreement might open */
const firstPage = Array.from(
  { length: 300 },
  (_, i) => `term${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}`,
).join(' ');

it.each([5, 40, 200])('takes %i words of the first page as the title', (words) => {
  setting.titleWords = words;
  expect(countWords(firstPage).title).toHaveLength(words);
});
