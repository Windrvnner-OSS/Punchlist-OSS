/** Compare all saved content, apart from the write stamp and revision that change on restoration. */
export function recordContent<T extends { rev: number; updatedAt: string }>(record: T) {
  const { rev: _rev, updatedAt: _updatedAt, ...content } = record;
  return content;
}
