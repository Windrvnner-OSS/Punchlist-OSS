/** A short title for a deletion note. The note's snapshot keeps the full text. */
export function snapshotTitle(snapshot: unknown): string {
  const record = (snapshot ?? {}) as { text?: unknown; title?: unknown };
  return String(record.text ?? record.title ?? '').slice(0, 120);
}
