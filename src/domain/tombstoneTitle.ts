/** The full title for a deletion note. Display escaping belongs to the renderer. */
export function snapshotTitle(snapshot: unknown): string {
  const record = (snapshot ?? {}) as { text?: unknown; title?: unknown };
  return String(record.text ?? record.title ?? '');
}
