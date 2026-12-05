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
