import { settled } from './settled';
import { cell, type KeptAsk } from '../domain/keptMerge';
import { logWrite, type LogWrite } from '../domain/logWrite';
import { keptLogColumns, resolveLogMapping } from '../domain/qaLogLayout';
import { ok, fail, invalid, resultValue, errorText, type Result } from '../domain/result';
import type { Mapping } from '../domain/importExport';
import type { QaLog, Question } from '../domain/model';
import { savesAsWorkbook, type SheetEdit } from '../domain/sheets';
import type { QaLogFiles } from '../ports';
import type { LogLater } from '../ports/qaLogs';

/**
 * Where each of a kept edit's rows that the log can't say for sure goes: for each, the index of the row picked in its
 * `rows`, -1 for a row of its own, or -2 to leave it in the archive. Closing the ask returns null for a later update.
 */
type KeptFile = { name: string; hash: string };
type PendingEdit = KeptAsk & { file: string };
export type PlaceKept = (
  ask: PendingEdit[], files: KeptFile[],
) => Promise<number[] | null | Result<number[]>>;

export const NEW_KEPT_ROW = -1;
export const LEAVE_KEPT_OUT = -2;

/** Each existing row can take at most one of the edits being placed. */
function keptRowTaken(asks: KeptAsk[], choices: (number | undefined)[], edit: number, candidate: number) {
  const row = asks[edit]?.rows[candidate]?.row;
  return row !== undefined && choices.some((choice, index) =>
    index !== edit && choice !== undefined && asks[index]?.rows[choice]?.row === row);
}

export function validKeptPlacement(asks: KeptAsk[], choices: number[]) {
  return choices.length === asks.length && asks.every((ask, edit) => {
    const choice = choices[edit];
    return choice === NEW_KEPT_ROW || choice === LEAVE_KEPT_OUT ||
      (Number.isInteger(choice) && !!ask.rows[choice] && !keptRowTaken(asks, choices, edit, choice));
  });
}

type LogTable = Extract<Awaited<ReturnType<QaLogFiles['read']>>, { ok: true }>['value'];
type KeptLogEdits = NonNullable<LogTable['kept']>;

/** File each kept edit once the log is saved, and count filed changes the row notices do not cover. */
export async function settleKeptLogEdits(
  files: QaLogFiles, log: QaLog, kept: KeptLogEdits | undefined, asked: Set<number>,
): Promise<number> {
  const left = (file: KeptLogEdits['files'][number]) =>
    !!file.left || !!file.clashes?.some((index) => !asked.has(index));
  const pending = kept?.files.map((file) => ({
    name: file.name, hash: file.hash, ...(left(file) ? { left: true } : {}),
  }));
  const done = pending?.length && files.settle
    ? await files.settle({ folder: log.folder, file: log.file, kept: pending })
    : undefined;
  const gone = new Set(done ? resultValue(done).gone : []);
  return (kept?.files ?? []).filter((file) => gone.has(file.name) && left(file)).length;
}

/** Kept steps rejected by the file are filed as they are, with the omitted edits reported. */
function leftInArchive(kept: KeptLogEdits): KeptLogEdits {
  const files = kept.files.map(({ name, hash, left, steps, clashes }) => ({
    name, hash, ...(left || steps || clashes?.length ? { left: true as const } : {}),
  }));
  return { files, steps: [], clashes: [] };
}

/** Place each retained edit where chosen. Edits left out will be filed in the archive. */
function placeLogEdits(kept: KeptLogEdits, choices: number[], below: number) {
  const picked: SheetEdit[] = [];
  const own: SheetEdit[] = [];
  const clashes = [...kept.clashes];
  const out = new Set<string>();
  let nextNewRow = below + 1;
  for (const [index, edit] of (kept.ask ?? []).entries()) {
    if (choices[index] === LEAVE_KEPT_OUT) {
      out.add(edit.file);
      continue;
    }
    const target = edit.rows[choices[index]];
    if (target) {
      picked.push(...target.steps);
      if (target.clash && !clashes.includes(target.row)) clashes.push(target.row);
      continue;
    }
    const row = nextNewRow++;
    own.push({ kind: 'rows', after: row - 1, count: 1 }, ...edit.add.map(({ col, value }) => cell(row, col, value)));
  }
  const files = kept.files.map((file) => out.has(file.name) ? { ...file, left: true as const } : file);
  return { picked, own, kept: { ...kept, files, clashes: clashes.sort((left, right) => left - right) } };
}

export async function readLinkedLog(files: QaLogFiles, log: QaLog, includeKept: boolean) {
  const { folder, file, sheet, headerRow, headers, mapping } = log;
  const kept = includeKept ? keptLogColumns(mapping) : undefined;
  const layout = { headers, mapping };
  const table = await settled(
    () => files.read({ folder, file }, { sheet, headerRow, layout, kept }),
    // The thrown error stays as the failure's cause.
    (error) => fail({ kind: 'failed', message: errorText(error), cause: error }),
  );
  if (!table.ok) return table;
  const resolved = table.value.mapping ? ok(table.value.mapping) : resolveLogMapping(layout, table.value);
  return resolved.ok ? ok({ table: table.value, mapping: resolved.value }) : resolved;
}

type LinkedRead = { table: LogTable; mapping: Mapping };
export type WrittenTable =
  | (LinkedRead & {
    status: 'written'; plan: LogWrite; kept?: KeptLogEdits; archive: string; stamp: string;
    /** the workbook a .csv, .xls or .xlsb log was saved as, which is the log from now on */
    file?: string;
  })
  | LogLater
  | { status: 'canceled' };

/** Ask only when a retained edit needs the person's choice of row. */
async function placePending(kept: KeptLogEdits | undefined, table: LogTable, plan: LogWrite, place?: PlaceKept) {
  const asks = kept?.ask ?? [];
  if (!place) {
    const pending = new Set(asks.map(({ file }) => file));
    const files = kept?.files.filter(({ name }) => !pending.has(name)) ?? [];
    return ok({ kept: kept && { ...kept, files }, picked: [] as SheetEdit[], own: [] as SheetEdit[] });
  }
  const selected = await place(asks, kept?.files ?? []);
  if (selected === null) return ok(null);
  if (!Array.isArray(selected) && !selected.ok) return selected;
  const choices = Array.isArray(selected) ? selected : selected.value;
  if (!validKeptPlacement(asks, choices)) {
    return fail(invalid('Each kept edit needs its own log row or placement'));
  }
  if (!kept) return ok({ kept, picked: [] as SheetEdit[], own: [] as SheetEdit[] });
  const below = table.lastRow - 1 + plan.steps.reduce((count, step) =>
    count + (step.kind === 'rows' ? step.count : 0), 0);
  return ok(placeLogEdits(kept, choices, below));
}

/** Write the current file snapshot, or resolve the layout again if a rejected retained edit requires a reread. */
export async function writeLinkedLog(
  files: QaLogFiles, log: QaLog, current: LinkedRead, questions: Question[], sent: Map<string, Record<string, string>>,
  place?: PlaceKept, currentLink: () => boolean = () => true,
): Promise<Result<WrittenTable>> {
  const { table, mapping } = current;
  // A retained edit that needs the person's row choice is found by the original's name, so these logs wait.
  const askWaiting = !place && Boolean(table.kept?.ask?.length);
  if (savesAsWorkbook(log.file) && askWaiting) return ok({ status: 'later', reason: 'conflict' });
  const plan = logWrite(table, mapping, questions, sent);
  const placement = await placePending(table.kept, table, plan, place);
  if (!placement.ok) return placement;
  if (!placement.value || !currentLink()) return ok({ status: 'canceled' });
  const { picked, own, kept } = placement.value;
  const steps = [...(kept?.steps ?? []), ...picked, ...plan.steps, ...own];
  if (!steps.length) return ok({ status: 'written', table, mapping, plan, kept, archive: '', stamp: table.stamp });
  // A young retained edit beside the original (even with a mature one) is found by the original's name, so wait for it.
  const editWaiting = table.retainedEditWaiting === true;
  if (savesAsWorkbook(log.file) && editWaiting) return ok({ status: 'later', reason: 'conflict' });
  const { folder, file, sheet } = log;
  const save = (steps: SheetEdit[], stamp: string) => settled(() => files.save({ folder, file, sheet, steps, stamp }));
  const saved = await save(steps, table.stamp);
  // Retained edits refused by the workbook are left in the archive and the save is planned again from a fresh read.
  if (!saved.ok && saved.error.kind === 'rejected' && kept?.steps.length && !place) {
    return writeWithoutKeptEdits(files, log, questions, sent, kept, save, currentLink);
  }
  // #1739: Picked cells were not in the plan. Leave the saved bytes eligible for the next poll.
  return writtenTable(saved, current, plan, kept, picked.length ? table.stamp : undefined);
}

type SaveLog = (steps: SheetEdit[], stamp: string) => ReturnType<QaLogFiles['save']>;

async function writeWithoutKeptEdits(
  files: QaLogFiles, log: QaLog, questions: Question[], sent: Map<string, Record<string, string>>,
  kept: KeptLogEdits, save: SaveLog, currentLink: () => boolean,
): Promise<Result<WrittenTable>> {
  const reread = await readLinkedLog(files, log, false);
  if (!reread.ok) return reread;
  const { table, mapping } = reread.value;
  const plan = logWrite(table, mapping, questions, sent);
  const archived = leftInArchive(kept);
  if (!currentLink()) return ok({ status: 'canceled' });
  const saved = plan.steps.length
    ? await save(plan.steps, table.stamp)
    : ok({ status: 'written' as const, archive: '', stamp: table.stamp });
  return writtenTable(saved, reread.value, plan, archived);
}

function writtenTable(
  saved: Awaited<ReturnType<SaveLog>>, current: LinkedRead, plan: LogWrite, kept: KeptLogEdits | undefined,
  observedStamp?: string,
): Result<WrittenTable> {
  if (!saved.ok) return saved;
  if (saved.value.status === 'later') return ok(saved.value);
  const { archive, stamp, file } = saved.value;
  const moved = file ? { file } : {};
  return ok({ status: 'written', ...current, plan, kept, archive, stamp: observedStamp ?? stamp, ...moved });
}
