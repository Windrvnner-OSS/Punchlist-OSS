import { random } from '../pageRankingRoom';
import type { LabelledQuestion } from './room';

export type VariantWriter = (query: string) => Promise<string[]>;
type WriterOptions = { hitRate: number; wrongRate: number; seed: number };

export function standInWriter(
  questions: LabelledQuestion[],
  { hitRate, wrongRate, seed }: WriterOptions,
): VariantWriter {
  const draw = random(seed);
  const byQuery = new Map(questions.map((question) => [question.text, question]));
  const withPhrases = questions.filter(({ phrase }) => phrase !== undefined);

  return async (query) => {
    const question = byQuery.get(query);
    if (!question) return [];
    if (draw() < hitRate) return question.phrase === undefined ? [] : [question.phrase];
    if (draw() >= wrongRate) return [];

    const candidates = withPhrases.filter(({ text }) => text !== query);
    const wrongPhrase = candidates[Math.floor(draw() * candidates.length)]?.phrase;
    return wrongPhrase === undefined ? [] : [wrongPhrase];
  };
}

/** the rank offset of reciprocal rank fusion: a test parameter, not a product decision */
const RANK_OFFSET = 60;

export function fuse(lists: string[][]): string[] {
  const firstPositions = new Map([...new Set(lists[0])].map((id, position) => [id, position]));
  const scores = new Map<string, number>();
  for (const list of lists) {
    let rank = 1;
    for (const id of new Set(list)) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RANK_OFFSET + rank));
      rank += 1;
    }
  }

  return [...scores].sort(([left, leftScore], [right, rightScore]) => {
    const leftPosition = firstPositions.get(left) ?? firstPositions.size;
    const rightPosition = firstPositions.get(right) ?? firstPositions.size;
    return rightScore - leftScore || leftPosition - rightPosition || left.localeCompare(right);
  }).map(([id]) => id);
}

export function searchWithVariants(
  rankFor: (query: string) => Promise<string[]>,
  writer: VariantWriter,
): (question: string) => Promise<string[]> {
  return async (question) => {
    const queries = new Set([question, ...await writer(question)]);
    const lists = await Promise.all([...queries].map(rankFor));
    return fuse(lists);
  };
}
