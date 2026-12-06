import { localYmd, type Question } from '../domain/model';
import { cellValue, holds, readLogCells, unreadLogRow, type LogWrite, type UnreadLogCell } from '../domain/logWrite';
import { ok } from '../domain/result';
import type { ImportField } from '../domain/importExport';
import { TakeFromQaLog } from './commands/qaLogs';
import type { WrittenTable } from './qaLogFile';
import type { Store } from './store';

/** a question's cells as the log writes them, in the app's terms (readLogCells), dated by the app's clock */
export const readCells = (store: Store, question: Question, cells: Record<string, string>) =>
  readLogCells(question, cells, localYmd(store.services.clock.now()));

type TakeTracking = Record<'held' | 'now' | 'changed', LogWrite['sent']>;

type SavedTable = Extract<WrittenTable, { status: 'written' }>;

/** Take against the same questions used to plan the update, even if one was deleted during the save (#1392). */
export async function takeLogEdits(
  store: Store,
  dealId: string,
  questions: Question[],
  { plan, table, mapping }: SavedTable,
  dealRev: number,
  tracking: TakeTracking,
) {
  const { taken, displaced, rowOf, unread } = plan;
  if (!Object.keys(taken).length) return ok(undefined);
  const before = questions.filter((question) => taken[question.id]);
  const set = Object.fromEntries(before.map((question) => [
    question.id, readCells(store, question, taken[question.id]),
  ]));
  const source = { questions: Object.fromEntries(before
    .filter(({ id }) => store.get().questions[id])
    .map(({ id, rev }) => [id, rev])) };
  const result = await store.dispatch(TakeFromQaLog, { dealId, set, source, displaced, dealRev }, { quiet: true });
  if (!result.ok) return result;

  for (const previous of before) {
    const { id } = previous;
    const cells = trackLogTake(previous, store.get().questions[id], taken[id], set[id], tracking);
    const index = rowOf.get(id);
    if (cells.length && index !== undefined) unread.push(unreadLogRow(table, mapping, index, cells));
  }
  unread.sort((first, second) => first.row - second.row);
  const count = Object.entries(displaced).filter(([id, fields]) =>
    Object.keys(fields).some((field) => tracking.changed[id]?.[field] !== undefined)).length;
  if (!count || result.value.unchanged) return ok(undefined);
  return ok({ command: 'undo' as const, handle: result.value.opId, count });
}

/** Keep the previous baseline for any take the app could not apply (#1932). */
function trackLogTake(
  previous: Question, current: Question | undefined, taken: Record<string, string>,
  read: Record<string, string>, { held, now, changed }: TakeTracking,
): UnreadLogCell[] {
  const { id } = previous;
  const cells: UnreadLogCell[] = [];
  for (const [field, value] of Object.entries(taken)) {
    if (current && holds(current, field, read[field])) {
      (changed[id] ??= {})[field] = cellValue(previous, field as ImportField);
      continue;
    }
    if (field === 'status' || field === 'priority' || field === 'response') cells.push({ field, value });
    // Do not mutate the write plan's cells. A deleted question can still be restored later.
    const prior = held[id]?.[field];
    now[id] = { ...now[id] };
    if (prior === undefined) delete now[id][field];
    else now[id][field] = prior;
  }
  return cells;
}

/** A clash in the file is reported against the matching app question. */
export function keptClashes(
  { plan, kept }: SavedTable, questions: Question[],
) {
  const asked = new Set<number>();
  const numbers = new Set<number>();
  if (kept?.clashes.length) {
    const matches = new Map([...plan.rowOf].map(([id, index]) => [index, id]));
    const byId = new Map(questions.map(({ id, n }) => [id, n]));
    for (const index of kept.clashes) {
      const number = byId.get(matches.get(index) ?? '');
      if (number === undefined) continue;
      asked.add(index);
      numbers.add(number);
    }
  }
  return { asked, clash: [...numbers].sort((left, right) => left - right) };
}
