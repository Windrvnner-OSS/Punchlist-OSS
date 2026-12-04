import { strict as assert } from 'node:assert';
import { indexWords } from '../../../src/backend/words';
import { control } from '../../../src/control';
import { random, type RoomDoc, vocabulary } from '../pageRankingRoom';

export interface LabelledQuestion {
  text: string;
  cls: 'exact' | 'partial' | 'identifier' | 'library' | 'paraphrase';
  docId: string;
  phrase?: string;
}

export type PageSlot = { doc: RoomDoc; pageIndex: number };
type Clause = { answer: string; query: string[]; rivalTerms: string[] };

/**
 * Every size in this file (400 questions a class, 4 words a concept, 3,000 background words, 50 long documents, the
 * rival count) is a test parameter chosen for deal scale, not a product decision. The numbers a report prints are
 * only meaningful relative to them.
 */
const CLASSES = ['exact', 'partial', 'identifier', 'library', 'paraphrase'] as const;
const QUESTION_COUNT = 400 * CLASSES.length;
const WORDS_PER_CONCEPT = 4;
const BACKGROUND_WORDS = 3000;
const LONG_DOCUMENTS = 50;
/** pages elsewhere that carry one word of a question in another sense; more than a results page, a chosen test scale */
export const RIVAL_PAGES = 20;

function libraryPairs(): { short: string; long: string }[] {
  return control.lists.synonyms.flatMap(([short, long]) => {
    // Use groups that start with a plain abbreviation followed by its full expansion.
    if (!long || !/^[A-Z]{2,}$/.test(short) || !long.includes(' ')) return [];
    if (indexWords(long).some((word) => indexWords(short).includes(word))) return [];
    return [{ short, long }];
  });
}

function zipfWords(rand: () => number, words: string[]): () => string {
  let total = 0;
  const cumulative = words.map((_, index) => {
    total += 1 / (index + 1);
    return total;
  });
  return () => {
    const draw = rand() * total;
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (draw < cumulative[middle]) high = middle;
      else low = middle + 1;
    }
    return words[low];
  };
}

function backgroundRoom(rand: () => number, words: string[]): RoomDoc[] {
  const zipf = zipfWords(rand, words);
  return buildRoomDocuments(rand, () => {
    const wordCount = 80 + Math.floor(rand() * 420);
    return Array.from({ length: wordCount }, zipf).join(' ');
  });
}

export function buildRoomDocuments(rand: () => number, makePage: () => string): RoomDoc[] {
  return Array.from({ length: 1000 }, (_, index) => {
    // Sample each part of the long-document range so even the smallest room meets the page count.
    const pageCount = index < LONG_DOCUMENTS
      ? 150 + Math.floor((index + rand()) * 151 / LONG_DOCUMENTS)
      : 1 + Math.floor(rand() * 6);
    const pages = Array.from({ length: pageCount }, makePage);
    return { id: `d${index}`, name: `Document ${index}.pdf`, pages };
  });
}

function makeClause(
  cls: LabelledQuestion['cls'],
  words: string[],
  index: number,
  pairs: ReturnType<typeof libraryPairs>,
): Clause {
  const [first, second, third, fourth] = words;
  const formA = `${first} ${second}`;
  switch (cls) {
    case 'exact':
      return { answer: formA, query: [first, second], rivalTerms: [first, second] };
    case 'partial':
      return { answer: formA, query: [first, third, fourth], rivalTerms: [first, third, fourth] };
    case 'paraphrase':
      return { answer: formA, query: [third, fourth], rivalTerms: [third, fourth] };
    case 'identifier': {
      const token = `ref${index}`;
      assert.deepEqual(indexWords(token), [token]);
      // the token is unique to its page; rivals carry a near identifier, which an exact word search must not confuse
      return { answer: token, query: [token], rivalTerms: [`${token}x`] };
    }
    case 'library': {
      const { short, long } = pairs[Math.floor(index / CLASSES.length) % pairs.length];
      return { answer: `${long} ${first}`, query: [short, first], rivalTerms: [first] };
    }
  }
}

function append({ doc, pageIndex }: PageSlot, sentence: string): void {
  doc.pages[pageIndex] += `\n${sentence}`;
}

export function addRivals(rand: () => number, pool: PageSlot[], target: RoomDoc, terms: string[]): void {
  const used = new Set([target.id]);
  while (used.size < RIVAL_PAGES + 1) {
    const slot = pool[Math.floor(rand() * pool.length)];
    if (used.has(slot.doc.id)) continue;
    const term = terms[Math.floor(rand() * terms.length)];
    append(slot, `The sample register lists ${term}.`);
    used.add(slot.doc.id);
  }
}

export function selectRoomPages(rand: () => number, docs: RoomDoc[], count: number) {
  const slots = docs.flatMap((doc) => doc.pages.map((_, pageIndex) => ({ doc, pageIndex })));
  const selected = new Set<PageSlot>();
  while (selected.size < count) {
    selected.add(slots[Math.floor(rand() * slots.length)]);
  }

  // Keep target pages in document order so validity tests can locate them from the fixture text.
  const targets = slots.filter((slot) => selected.has(slot));
  const rivalPool = slots.filter((slot) => !selected.has(slot));
  return { targets, rivalPool };
}

/** how many distinct abbreviation pairs the library questions draw on (they repeat across the 400 questions) */
export const libraryPairCount = (): number => libraryPairs().length;

export function buildSearchRoom(seed: number): { docs: RoomDoc[]; questions: LabelledQuestion[] } {
  const rand = random(seed);
  const pairs = libraryPairs();
  assert(pairs.length > 0);
  const libraryWords = new Set(pairs.flatMap(({ short, long }) => indexWords(`${short} ${long}`)));
  const vocabularySize = BACKGROUND_WORDS + QUESTION_COUNT * WORDS_PER_CONCEPT;
  const words = vocabulary(rand, vocabularySize + libraryWords.size).filter((word) => !libraryWords.has(word));
  const concepts = words.slice(BACKGROUND_WORDS, vocabularySize);
  assert.equal(new Set(concepts).size, QUESTION_COUNT * WORDS_PER_CONCEPT);

  const docs = backgroundRoom(rand, words.slice(0, BACKGROUND_WORDS));
  const { targets, rivalPool } = selectRoomPages(rand, docs, QUESTION_COUNT);
  const questions = targets.map((slot, index) => {
    const cls = CLASSES[index % CLASSES.length];
    const offset = index * WORDS_PER_CONCEPT;
    const words = concepts.slice(offset, offset + WORDS_PER_CONCEPT);
    const { answer, query, rivalTerms } = makeClause(cls, words, index, pairs);
    append(slot, `The controlling provision is ${answer}.`);
    addRivals(rand, rivalPool, slot.doc, rivalTerms);
    const question: LabelledQuestion = { text: query.join(' '), cls, docId: slot.doc.id };
    if (cls !== 'identifier') question.phrase = answer;
    return question;
  });
  return { docs, questions };
}
