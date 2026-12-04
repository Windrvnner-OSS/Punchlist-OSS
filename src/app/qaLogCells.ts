import { matchesQaLogPick } from './qaLogVersion';
import type { QaLog } from '../domain/model';
import { localYmd, type Question } from '../domain/model';
import { cellValue, holds, matchRows, readLogCells, type LogWrite } from '../domain/logWrite';
import type { ImportField } from '../domain/importExport';
import { TakeFromQaLog } from './commands/qaLogs';
import type { WrittenTable } from './qaLogFile';
import type { Store } from './store';

/** a question's cells as the log writes them, in the app's terms (readLogCells), dated by the app's clock */
export const readCells = (store: Store, question: Question, cells: Record<string, string>) =>
  readLogCells(question, cells, localYmd(store.services.clock.now()));

function comparedValues(qs: Question[], taken: Record<string, Record<string, string>>) {
  const byId = new Map(qs.map((q) => [q.id, q] as const));
  return Object.fromEntries(Object.entries(taken).flatMap(([id, cells]) => {
    const q = byId.get(id);
    return q ? [[id, Object.fromEntries(Object.keys(cells).map((k) => [k, cellValue(q, k as ImportField)]))]] : [];
  }));
}

/** Take against the same questions used to plan the update, even if one was deleted during the save (#1392). */
export async function takeLogEdits(
  store: Store,
  dealId: string,
  questions: Question[],
  taken: LogWrite['taken'],
  dealRev: number,
  tracking: Record<'held' | 'now' | 'kept' | 'changed', LogWrite['sent']>,
) {
  const before = questions.filter((question) => taken[question.id]);
  const set = Object.fromEntries(before.map((question) => [
    question.id, readCells(store, question, taken[question.id]),
  ]));
  const expect = comparedValues(questions, taken);
  const result = await store.dispatch(TakeFromQaLog, { dealId, set, expect, dealRev }, { quiet: true });
  if (!result.ok) return result;

  const { held, now, kept, changed } = tracking;
  for (const previous of before) {
    const id = previous.id;
    const question = store.get().questions[id];
    for (const [field, value] of Object.entries(taken[id])) {
      if (question && holds(question, field, set[id][field])) {
        (changed[id] ??= {})[field] = cellValue(previous, field as ImportField);
        continue;
      }
      if (question) (kept[id] ??= {})[field] = value;
      // Only applied takes become the last-written value. A deleted question can be restored later.
      const prior = held[id]?.[field];
      now[id] = { ...now[id] };
      if (prior === undefined) delete now[id][field];
      else now[id][field] = prior;
    }
  }
  return result;
}

/** A choice made while saving counts toward the update it answers. */
export function includeLateLogPicks(
  questions: Question[], chosen: Set<string>, last: QaLog['last'], sent: LogWrite['sent'], kept: LogWrite['sent'],
) {
  for (const question of questions) {
    const { id, logPick } = question;
    if (chosen.has(id) || !logPick || !matchesQaLogPick(last, question)) continue;
    includePickedCells(id, logPick.sent, sent, kept);
  }
}

function includePickedCells(
  id: string, picks: Record<string, string>, sent: LogWrite['sent'], kept: LogWrite['sent'],
) {
  for (const [field, value] of Object.entries(picks)) {
    // A cell changed in the file since the person chose still belongs to the file.
    const held = kept[id]?.[field];
    if (held !== undefined && held !== value) continue;
    sent[id] = { ...sent[id], [field]: value };
    if (!kept[id]) continue;
    delete kept[id][field];
    if (!Object.keys(kept[id]).length) delete kept[id];
  }
}

/** A clash in the file is reported against the matching app question. */
export function keptClashes(
  { table, mapping, kept }: Extract<WrittenTable, { status: 'written' }>,
  questions: Question[], sent: Map<string, Record<string, string>>,
) {
  const asked = new Set<number>();
  const numbers = new Set<number>();
  if (kept?.clashes.length) {
    const matches = new Map([...matchRows(table, mapping, questions, sent)].map(([id, index]) => [index, id]));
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
