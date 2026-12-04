import { derivedId } from './derivedId';
import { key } from './checklist';
import type { ImportRow } from './importExport';
import { matchQuestions, type MatchQuestion, type MatchRow, type SenderOf } from './qaMatch';

/** What an imported question's id is made from: the deal, the file's own number, the party and the wording. */
export const importedParts = (dealId: string, row: MatchRow) =>
  [dealId, row.n == null ? '' : String(row.n), key(row.askedBy), key(row.text)];

/** The id of the k-th row of a file with the same parts (k is 0 for the first). */
export const importedIdAt = (parts: readonly string[], index: number) =>
  derivedId('q', index ? [...parts, String(index)] : parts);

/** Each row's parts and its position among the rows of the file with the same parts, whether or not it creates. */
export function rowOrdinals(dealId: string, rows: MatchRow[]) {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const parts = importedParts(dealId, row);
    const base = parts.join('\0');
    const index = seen.get(base) ?? 0;
    seen.set(base, index + 1);
    return { parts, index };
  });
}

/** The question each row created, by its id; `kept` says whether a question still has its row's text and party. */
function createdByRows<Q extends MatchQuestion>(
  dealId: string, rows: MatchRow[], questions: ReadonlyMap<string, Q>, kept: (row: MatchRow, question: Q) => boolean,
) {
  const found = new Map<number, string>();
  for (const [at, { parts, index }] of rowOrdinals(dealId, rows).entries()) {
    const question = questions.get(importedIdAt(parts, index));
    if (question && kept(rows[at], question)) found.set(at, question.id);
  }
  return found;
}

/**
 * #1770: `matchQuestions` where each row first finds the question it created, so that a file read again finds each
 * row's own question even when the main-log number it was given differs from the file's. Only a question that still
 * has the row's text and party counts, so a person's later edit is never written over. Questions in `pools` are
 * looked up in order, as `matchQuestions` does; the first pool is the one a created question is found in.
 */
export function matchCreatedFirst<Q extends MatchQuestion>(
  dealId: string, rows: MatchRow[], pools: Q[][], senders?: SenderOf<Q>[],
): Map<number, string> {
  const [live = []] = pools;
  const created = createdByRows(dealId, rows, new Map(live.map((q) => [q.id, q])),
    (row, question) => matchQuestions([row], [[question]], senders).size > 0);
  const taken = new Set(created.values());
  const remaining = rows.flatMap((row, at) => (created.has(at) ? [] : [{ row, at }]));
  const untaken = pools.map((pool) => pool.filter(({ id }) => !taken.has(id)));
  const matched = new Map(created);
  for (const [index, id] of matchQuestions(remaining.map(({ row }) => row), untaken, senders)) {
    matched.set(remaining[index].at, id);
  }
  return matched;
}
