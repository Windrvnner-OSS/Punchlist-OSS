import { processDeadlines } from '../../setup/processDeadlines';
// @vitest-environment node
import { createHash } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import { indexWords } from '../../../src/backend/words';
import boilerplate from './data/boilerplate.json';
import pairs from './data/englishPairs.json';
import { buildEnglishRoom } from './englishRoom';

vi.setConfig(processDeadlines('testTimeout'));

type EnglishRoom = ReturnType<typeof buildEnglishRoom>;
let room: EnglishRoom;

beforeAll(() => {
  room = buildEnglishRoom(7);
});

it('builds 1,000 documents and 700 questions of each class', () => {
  const sizes = room.docs.map(({ pages }) => pages.length);
  expect(room.docs).toHaveLength(1000);
  expect(new Set(room.docs.map(({ id }) => id)).size).toBe(1000);
  expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThanOrEqual(12000);
  expect(sizes.filter((size) => size >= 150 && size <= 300)).toHaveLength(50);
  expect(sizes.filter((size) => size >= 1 && size <= 6)).toHaveLength(950);
  expect(room.questions).toHaveLength(2100);
  for (const cls of ['exact', 'partial', 'paraphrase']) {
    expect(room.questions.filter((question) => question.cls === cls)).toHaveLength(700);
  }
});

it('inserts each passage between boilerplate sentences on its own labelled page', () => {
  const passages = new Set(pairs.map(({ p }) => p));
  const background = new Set(boilerplate);
  const targets = new Map<string, string>();
  let rivalCount = 0;
  const unindexedRivalWords = new Set<string>();
  for (const { id, pages } of room.docs) {
    for (const page of pages) {
      const lines = page.split('\n');
      const inserted = lines.filter((line) => passages.has(line));
      expect(inserted.length).toBeLessThanOrEqual(1);
      const backgroundCount = lines.filter((line) => background.has(line)).length;
      expect(backgroundCount).toBeGreaterThanOrEqual(8);
      expect(backgroundCount).toBeLessThanOrEqual(16);
      for (const [, word] of page.matchAll(/^The sample register lists ([\p{L}\p{N}]+)\.$/gmu)) {
        rivalCount += 1;
        if (indexWords(word).length !== 1) unindexedRivalWords.add(word);
      }
      for (const passage of inserted) {
        const index = lines.indexOf(passage);
        expect(background.has(lines[index - 1])).toBe(true);
        expect(background.has(lines[index + 1])).toBe(true);
        expect(targets.has(passage)).toBe(false);
        targets.set(passage, id);
      }
    }
  }
  expect(rivalCount).toBe(2100 * 20);
  expect([...unindexedRivalWords]).toEqual([]);
  expect(targets.size).toBe(700);
  for (const { phrase, docId } of room.questions) {
    expect(targets.get(phrase ?? '')).toBe(docId);
  }
});

it.each([
  ['exact', null],
  ['partial', 1],
  ['paraphrase', 0],
] as const)('gives %s questions the intended overlap with their inserted passage', (cls, overlap) => {
  const byPassage = new Map(pairs.map(({ p, q }) => [p, q]));
  const questions = room.questions.filter((question) => question.cls === cls);
  expect(new Set(questions.map(({ phrase }) => phrase)).size).toBe(700);
  for (const { text, phrase } of questions) {
    const passageWords = indexWords(phrase ?? '');
    const queryWords = indexWords(text);
    const shared = [...new Set(queryWords.filter((word) => passageWords.includes(word)))];
    const original = byPassage.get(phrase ?? '');
    expect(original).toBeDefined();
    if (cls === 'exact') {
      expect(queryWords, text).toEqual(passageWords);
    } else {
      expect(shared, text).toHaveLength(overlap ?? 0);
      if (cls === 'paraphrase') {
        expect(text).toBe(original);
      } else {
        const longest = passageWords.reduce((best, word) => word.length > best.length ? word : best);
        expect(shared).toEqual([longest]);
        expect(text.slice(0, text.lastIndexOf(' '))).toBe(original);
      }
    }
  }
});

function digest(value: EnglishRoom): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

it('rebuilds the same room from the same seed', () => {
  expect(room.docs).toHaveLength(1000);
  expect(digest(buildEnglishRoom(7))).toBe(digest(room));
});

it('builds a different room from a different seed', () => {
  expect(digest(buildEnglishRoom(8))).not.toBe(digest(room));
});

it('keeps boilerplate to at most one indexed word in common with each passage or question', () => {
  expect(new Set(boilerplate).size).toBe(240);
  expect(boilerplate).toHaveLength(240);
  const pairTexts = pairs.flatMap(({ p, q }) => [new Set(indexWords(p)), new Set(indexWords(q))]);
  const conflicts = boilerplate.flatMap((sentence) => {
    const words = [...new Set(indexWords(sentence))];
    return pairTexts.some((terms) => words.filter((word) => terms.has(word)).length > 1) ? [sentence] : [];
  });
  expect(conflicts).toEqual([]);
});
