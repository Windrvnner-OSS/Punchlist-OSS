import { indexWords, tokens } from '../../../src/backend/words';
import { random, type RoomDoc } from '../pageRankingRoom';
import boilerplate from './data/boilerplate.json';
import pairs from './data/englishPairs.json';
import { addRivals, buildRoomDocuments, type LabelledQuestion, type PageSlot, selectRoomPages } from './room';

function makePage(rand: () => number): string {
  const count = 8 + Math.floor(rand() * 9);
  return Array.from({ length: count }, () => boilerplate[Math.floor(rand() * boilerplate.length)]).join('\n');
}

function insertPassage(rand: () => number, { doc, pageIndex }: PageSlot, passage: string): void {
  const lines = doc.pages[pageIndex].split('\n');
  const offset = 1 + Math.floor(rand() * (lines.length - 1));
  lines.splice(offset, 0, passage);
  doc.pages[pageIndex] = lines.join('\n');
}

function indexedQueryWords(text: string): { word: string; queryWord: string }[] {
  // Keep the surface form when re-indexing a folded word would drop it (for example, "owns" becomes "own").
  return tokens(text).flatMap((token) => indexWords(token).map((word) => ({
    word,
    queryWord: indexWords(word)[0] === word ? word : token,
  })));
}

function labelQuestions(passage: string, question: string, docId: string): LabelledQuestion[] {
  const words = indexedQueryWords(passage);
  const longest = words.reduce((best, next) => next.word.length > best.word.length ? next : best);
  return [
    { cls: 'exact', text: words.map(({ queryWord }) => queryWord).join(' '), docId, phrase: passage },
    { cls: 'partial', text: `${question} ${longest.queryWord}`, docId, phrase: passage },
    { cls: 'paraphrase', text: question, docId, phrase: passage },
  ];
}

export function buildEnglishRoom(seed: number): { docs: RoomDoc[]; questions: LabelledQuestion[] } {
  const rand = random(seed);
  const docs = buildRoomDocuments(rand, () => makePage(rand));
  const { targets, rivalPool } = selectRoomPages(rand, docs, pairs.length);
  const questions = pairs.flatMap(({ p, q }, index) => {
    const target = targets[index];
    insertPassage(rand, target, p);
    const labelled = labelQuestions(p, q, target.doc.id);
    for (const question of labelled) {
      const terms = indexedQueryWords(question.text).map(({ queryWord }) => queryWord);
      addRivals(rand, rivalPool, target.doc, terms);
    }
    return labelled;
  });
  return { docs, questions };
}
