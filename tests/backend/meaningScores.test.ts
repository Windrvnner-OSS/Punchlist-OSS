import { expect, it } from 'vitest';
import { scoreMeaning } from '../../src/backend/meaningScores';

it('takes_the_best_chunk_even_when_it_is_last', () => {
  const documents = [
    { docId: 'A', vectors: Float32Array.of(-1, 0, 1, 0) },
    { docId: 'B', vectors: Float32Array.of(0, 1) },
    { docId: 'C', vectors: Float32Array.of(-1, 0) },
    { docId: 'D', vectors: Float32Array.of() },
  ];
  expect(scoreMeaning([Float32Array.of(1, 0)], documents, 2)).toEqual(
    new Map([['A', 1], ['B', 0], ['C', -1]]),
  );
  expect(scoreMeaning([Float32Array.of(1, 0), Float32Array.of(-1, 0)], documents, 2)).toEqual(
    new Map([['A', 1], ['B', 0], ['C', 1]]),
  );
});

it('agrees with reference cosine over a generated matrix', () => {
  const unit = (angle: number) => Float32Array.of(Math.cos(angle), Math.sin(angle));
  const queries = [unit(0.3), unit(2.7)];
  const corpus = Array.from({ length: 1_000 }, (_, index) =>
    Array.from({ length: index % 2 ? 15 : 14 }, (_, page) => unit(index * 10 + page)));
  const documents = corpus.map((rows, index) => ({
    docId: String(index),
    vectors: Float32Array.from(rows.flatMap((row) => [...row])),
  }));
  const scores = scoreMeaning(queries, documents, 2);

  for (const [index, rows] of corpus.entries()) {
    const expected = Math.max(...rows.flatMap((row) => queries.map((query) =>
      (row[0] * query[0] + row[1] * query[1]) / (Math.hypot(...row) * Math.hypot(...query)))));
    expect(scores.get(String(index))).toBeCloseTo(expected, 6);
  }
});

it('keeps the best score across successive batches for the same document', () => {
  const query = [Float32Array.of(1, 0)];
  const batches = [
    { docId: 'agreement', vectors: Float32Array.of(1, 0) },
    { docId: 'agreement', vectors: Float32Array.of(-1, 0) },
  ];
  expect(scoreMeaning(query, batches, 2)).toEqual(new Map([['agreement', 1]]));
});
