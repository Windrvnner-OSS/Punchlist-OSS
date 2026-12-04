import type { ImportRow } from '../../domain/importExport';
import { derivedId } from '../../domain/derivedId';
import { key } from '../../domain/checklist';

/** What an imported question's id is made from: the deal, the file's own number, the party and the wording. */
export const importedParts = (dealId: string, row: ImportRow) =>
  [dealId, row.n == null ? '' : String(row.n), key(row.askedBy), key(row.text)];

/** The id of the k-th row of a file with the same parts (k is 0 for the first). */
export const importedIdAt = (parts: readonly string[], index: number) =>
  derivedId('q', index ? [...parts, String(index)] : parts);

/**
 * #1770: The question each row created, by its id, so that importing an unchanged file again finds each row's own
 * question even when the main-log number it was given differs from the file's. Only a question that still has the
 * row's text and party counts, so a person's later edit is never written over.
 */
export function createdByRows<Q extends { id: string }>(
  dealId: string, rows: ImportRow[], questions: ReadonlyMap<string, Q>,
  sameRow: (row: ImportRow, question: Q) => boolean,
) {
  const seen = new Map<string, number>();
  const found = new Map<number, string>();
  for (const [at, row] of rows.entries()) {
    const parts = importedParts(dealId, row);
    const base = parts.join('\0');
    const index = seen.get(base) ?? 0;
    seen.set(base, index + 1);
    const question = questions.get(importedIdAt(parts, index));
    if (question && sameRow(row, question)) found.set(at, question.id);
  }
  return found;
}
