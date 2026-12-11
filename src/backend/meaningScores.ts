import { candidatePairKey, type MeaningCandidatePair } from './meaningSearch';

export function* splitRows(vectors: Float32Array, dimensions: number) {
  for (let start = 0; start < vectors.length; start += dimensions) {
    yield vectors.subarray(start, start + dimensions);
  }
}

type ReadRows = (ids: ReadonlySet<string>) => Iterable<{ docId: string; vectors: Float32Array }>;

export function scorePassagePairs(
  pairs: readonly MeaningCandidatePair[], rows: ReadRows, dimensions: number,
): Map<string, number> {
  const adjacency = new Map<string, Set<string>>();
  for (const [left, right] of pairs) {
    const neighbours = adjacency.get(left) ?? new Set<string>();
    neighbours.add(right);
    adjacency.set(left, neighbours);
  }
  const scores = new Map<string, number>();
  for (const [left, neighbours] of adjacency) {
    // Reuse each source block across its nominated neighbours and keep the reader's cache and streaming bounds.
    for (const { vectors } of rows(new Set([left]))) {
      const passages = [...splitRows(vectors, dimensions)];
      for (const [right, score] of scoreMeaning(passages, rows(neighbours), dimensions)) {
        const key = candidatePairKey([left, right]);
        // Provisional reduction for families. Task 8 measures the best passage match against a top-match mean.
        scores.set(key, Math.max(scores.get(key) ?? -Infinity, score));
      }
    }
  }
  return scores;
}

export function scoreMeaning(
  queries: readonly Float32Array[],
  documents: Iterable<{ docId: string; vectors: Float32Array }>,
  dimensions: number,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const { docId, vectors } of documents) {
    if (!vectors.length) continue;
    let best = scores.get(docId) ?? -Infinity;
    for (const query of queries) {
      for (let offset = 0; offset < vectors.length; offset += dimensions) {
        let score = 0;
        for (let column = 0; column < dimensions; column++) {
          score += query[column] * vectors[offset + column];
        }
        best = Math.max(best, score);
      }
    }
    scores.set(docId, best);
  }
  return scores;
}
