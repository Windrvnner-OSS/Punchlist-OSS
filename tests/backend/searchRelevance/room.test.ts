import { processDeadlines } from '../../setup/processDeadlines';
// @vitest-environment node
import { createHash } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import { indexWords } from '../../../src/backend/words';
import { control } from '../../../src/control';
import { buildSearchRoom, type LabelledQuestion, RIVAL_PAGES } from './room';

vi.setConfig(processDeadlines('testTimeout'));

type SearchRoom = ReturnType<typeof buildSearchRoom>;
let room: SearchRoom;
let targets: { docId: string; page: string; clause: string }[];

beforeAll(() => {
  room = buildSearchRoom(7);
  targets = room.docs.flatMap(({ id, pages }) => pages.flatMap((page) => {
    const clause = page.match(/^The controlling provision is (.+)\.$/m)?.[1];
    return clause === undefined ? [] : [{ docId: id, page, clause }];
  }));
});

it('builds a room at deal scale with 400 questions of each class', () => {
  const sizes = room.docs.map(({ pages }) => pages.length);
  expect(new Set(room.docs.map(({ id }) => id)).size).toBe(1000);
  expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThanOrEqual(12000);
  expect(sizes.filter((size) => size >= 150 && size <= 300)).toHaveLength(50);
  expect(sizes.filter((size) => size >= 1 && size <= 6)).toHaveLength(950);
  expect(room.questions).toHaveLength(2000);
  for (const cls of ['exact', 'partial', 'identifier', 'library', 'paraphrase']) {
    expect(room.questions.filter((question) => question.cls === cls)).toHaveLength(400);
  }
});

it('places each answer on a distinct target page in its labelled document', () => {
  expect(targets).toHaveLength(2000);
  expect(targets.map(({ docId }) => docId)).toEqual(room.questions.map(({ docId }) => docId));
  expect(new Set(targets.map(({ clause }) => clause)).size).toBe(2000);
});

function cases(cls: LabelledQuestion['cls']) {
  expect(room.questions.filter((question) => question.cls === cls)).toHaveLength(400);
  return room.questions.flatMap((question, index) => question.cls === cls ? [{ question, ...targets[index] }] : []);
}

it.each(['exact', 'partial', 'paraphrase', 'library'] as const)('labels the target phrase for %s', (cls) => {
  for (const { question, clause } of cases(cls)) {
    expect(question.phrase).toBe(clause);
  }
});

it('places every exact query word on its target page', () => {
  for (const { question, page, clause } of cases('exact')) {
    const words = indexWords(question.text);
    expect(words).toHaveLength(2);
    expect(indexWords(clause)).toEqual(words);
    expect(indexWords(page)).toEqual(expect.arrayContaining(words));
  }
});

it('shares exactly one indexed word between a partial query and its target page', () => {
  for (const { question, page, clause } of cases('partial')) {
    const words = indexWords(question.text);
    const indexedPage = new Set(indexWords(page));
    expect(words).toHaveLength(3);
    expect(indexWords(clause)).toHaveLength(2);
    expect(words.filter((word) => indexedPage.has(word))).toEqual(words.slice(0, 1));
  }
});

it('shares no indexed words between a paraphrase query and its target page', () => {
  for (const { question, page, clause } of cases('paraphrase')) {
    const words = indexWords(question.text);
    const indexedPage = new Set(indexWords(page));
    expect(words).toHaveLength(2);
    expect(indexWords(clause)).toHaveLength(2);
    expect(words.filter((word) => indexedPage.has(word))).toEqual([]);
  }
});

it('keeps every alphanumeric identifier whole in the index', () => {
  for (const { question, clause } of cases('identifier')) {
    expect(question.text).toMatch(/^[a-z]+[0-9]+$/);
    expect(indexWords(question.text)).toEqual([question.text]);
    expect(clause).toBe(question.text);
  }
});

it('uses real abbreviation pairs alongside unique topics', () => {
  for (const { question, clause } of cases('library')) {
    const [short, topic] = question.text.split(' ');
    const long = clause.slice(0, -(topic.length + 1));
    expect(clause).toBe(`${long} ${topic}`);
    expect(long).toContain(' ');
    expect(control.lists.synonyms.some((group) => group.includes(short) && group.includes(long))).toBe(true);
  }
});

it('uses distinct indexed concept words across questions', () => {
  const words = [
    ...cases('exact').flatMap(({ clause }) => indexWords(clause)),
    ...cases('partial').flatMap(({ question, clause }) =>
      indexWords(clause).concat(indexWords(question.text).slice(1))),
    ...cases('paraphrase').flatMap(({ question, clause }) => indexWords(clause).concat(indexWords(question.text))),
    ...cases('library').flatMap(({ question }) => indexWords(question.text).slice(1)),
  ];
  expect(words).toHaveLength(4400);
  expect(new Set(words).size).toBe(words.length);
});

it('puts one unrelated query term on the rival pages in distinct rival documents', () => {
  expect(room.questions).toHaveLength(2000);
  const rivalDocs = new Map<string, string[]>();
  for (const { id, pages } of room.docs) {
    for (const page of pages) {
      const mentions = [...page.matchAll(/^The sample register lists (.+)\.$/gm)];
      expect(new Set(mentions.map((mention) => mention[1])).size).toBe(mentions.length);
      for (const [, word] of mentions) {
        const docs = rivalDocs.get(word) ?? [];
        docs.push(id);
        rivalDocs.set(word, docs);
      }
    }
  }
  for (const { text, cls, docId } of room.questions) {
    const terms = text.split(' ');
    const rivalTerms = cls === 'library' ? terms.slice(1) : cls === 'identifier' ? [`${text}x`] : terms;
    const docs = rivalTerms.flatMap((term) => rivalDocs.get(term) ?? []);
    expect(new Set(docs).size).toBe(RIVAL_PAGES);
    expect(docs).toHaveLength(RIVAL_PAGES);
    expect(docs).not.toContain(docId);
  }
});

function digest(value: SearchRoom): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

it('rebuilds the same room from the same seed', () => {
  expect(room.docs).toHaveLength(1000);
  expect(digest(buildSearchRoom(7))).toBe(digest(room));
});

it('builds a different room from a different seed', () => {
  expect(digest(buildSearchRoom(8))).not.toBe(digest(room));
});
