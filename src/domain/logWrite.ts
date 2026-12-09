import { isNameField, namesMatch } from './names';
/**
 * What the app writes back into the deal's Q&A log. The log stays the person's own file, in its own
 * format, columns and look, and is kept up to date as an IB Q&A log is: every column it has is filled in
 * from the app. An empty cell takes the app's value, if it has one; nothing is made up. A filled cell the app changed since
 * it last wrote it is updated, but not one someone else changed in the log since: theirs stands, and any difference
 * in the text counts as a change. Questions the log lacks get rows of their own at the end. The app adds no columns.
 */
import type { Question, UnreadLogRow } from './model';
import type { ReadTable, SheetEdit } from './sheets';
import {
  prepareImport, IMPORT_FIELDS, mappedCell, sameText, STATUS_LABEL, type Mapping, type ImportField,
} from './importExport';
import { matchQuestions } from './qaMatch';
import { numberParts } from './questionNumber';

/** every field the app keeps up to date in the log, where the log has a column for it */
export const FIELDS: ImportField[] = [
  'n', 'text', 'askedBy', 'received', 'workstream', 'priority', 'status', 'response', 'respondedBy', 'responded',
];
/** a date field's step says so, so a workbook gets a real date in the column's own format */
const dated = (k: ImportField) => (k === 'received' || k === 'responded' ? { date: true as const } : {});
/** a question's value for a field, as the app writes it */
export function cellValue(q: Question, k: ImportField): string { return k === 'status' ? STATUS_LABEL[q.status] ?? '' : k === 'n' ? String(q.n) : String((q as unknown as Record<string, unknown>)[k] ?? ''); }

export type UnreadLogCell = UnreadLogRow['cells'][number];

type LogTable = Pick<ReadTable, 'rows' | 'lines' | 'cols' | 'lastRow'>;
type SentCells = ReadonlyMap<string, Readonly<Record<string, string>>>;

export interface LogWrite {
  rowOf: Map<string, number>;
  unread: UnreadLogRow[];
  steps: SheetEdit[];
  /** questions given a row of their own at the end of the log */
  added: number;
  /** log rows given a response they did not have */
  answered: number;
  /** log rows with a cell brought up to date */
  updated: number;
  /** Competing app values set aside when the log wins, by question id and field. */
  displaced: Record<string, Record<string, string>>;
  /** what the log holds of the app's after these steps, by question id and field: what was written, a cell that already said
   * the same (as the log writes it), and for a cell kept as someone wrote it, what the app had sent before. The next update's `sent`. */
  sent: Record<string, Record<string, string>>;
  /**
   * Cells only the log changed, including a first response where the app has none. The app takes these as the latest.
   * By question id and field, what the log says. Not written, and not in `kept`.
   */
  taken: Record<string, Record<string, string>>;
}

/**
 * The import's exact wording and sender lookup, preferring the row's number. The wording and sender the app last
 * wrote also count, so an app correction stays on the same row (#1932).
 */
export function matchRows(
  table: Pick<ReadTable, 'rows'>, mapping: Mapping, questions: Question[], sent: SentCells = new Map(),
): Map<string, number> {
  const cell = mappedCell.bind(null, mapping);
  const at = table.rows.flatMap((row, index) => cell(row, 'text').trim() ? [index] : []);
  const rows = at.map((index) => {
    const row = table.rows[index];
    return { n: numberParts(cell(row, 'n'))?.n ?? null, text: cell(row, 'text'), askedBy: cell(row, 'askedBy') };
  });
  const senders = [(q: Question) => q.askedBy, (q: Question) => sent.get(q.id)?.askedBy ?? ''];
  const lastRow = sent.size ? (q: Question) => lastWrittenRow(sent.get(q.id)) : undefined;
  const matched = matchQuestions(rows, [questions], senders, lastRow);
  return new Map([...matched].map(([index, id]) => [id, at[index]]));
}

/** Use the workbook's own number with its last-written wording (#1932). */
function lastWrittenRow(sent: Readonly<Record<string, string>> | undefined) {
  if (!sent?.text) return undefined;
  return { text: sent.text, n: numberParts(sent.n ?? '')?.n ?? null };
}

export function unreadLogRow(table: LogTable, mapping: Mapping, index: number, cells: UnreadLogCell[]): UnreadLogRow {
  return { row: table.lines[index], text: mappedCell(mapping, table.rows[index], 'text'), cells };
}

/**
 * What the log holds for each question it has a row for, field by field, as written, where the app already says the same
 * (as logWrite judges it): when a file becomes the deal's log this is recorded as what the app last wrote, so the next
 * update brings those cells up to date with what a person changes in the app. A cell that says something else (a file
 * imported as new questions beside the app's own) is not the app's: it stays theirs, and an update keeps it.
 */
export function logHolds(table: Pick<ReadTable, 'rows'>, mapping: Mapping, questions: Question[]): Record<string, Record<string, string>> {
  const rows = table.rows; const width = Math.max(0, ...rows.map((r) => r.length));
  const w = logWrite({ rows, cols: Array.from({ length: width }, (_, i) => i), lines: rows.map((_, i) => i + 2), lastRow: rows.length + 1 }, mapping, questions);
  const out: Record<string, Record<string, string>> = {};
  for (const [id, i] of w.rowOf) {
    const now: Record<string, string> = {};
    for (const [field, value] of Object.entries(w.sent[id] ?? {})) {
      const column = mapping[field as ImportField];
      // A proposed take has yet to reach the app, so this import does not establish a shared value.
      if (column == null || w.taken[id]?.[field] !== undefined) continue;
      const cell = mappedCell(mapping, rows[i], field as ImportField);
      if (hasCellValue(field, cell) && value === cell) now[field] = value;
    }
    out[id] = now;
  }
  return out;
}

// A Response can contain only spaces, tabs or a workbook control character (#1392).
function hasCellValue(field: string, value: string): boolean {
  return field === 'response' ? value !== '' : !!value.trim();
}

function sameCellText(field: string, first: string, second: string): boolean {
  // A stored Response, including a lone control character, is different from an empty cell.
  if (field === 'response' && (first === '' || second === '')) return first === second;
  return isNameField(field) ? namesMatch(first, second) : sameText(first, second);
}

// Status and priority can be written in the log's own case.
function sameField(field: ImportField, first: string, second: string): boolean {
  return field === 'status' || field === 'priority'
    ? first.toLowerCase() === second.toLowerCase()
    : sameCellText(field, first, second);
}

function logSaysSame(field: ImportField, log: string, read: string, app: string): boolean {
  // Leave a date the import could not settle (11/02 either way) as the log writes it.
  if ((field === 'received' || field === 'responded') && !read && log.trim()) return true;
  return sameField(field, read, app) || sameCellText(field, log, app);
}

function hasLogEdit(field: ImportField, log: string, sent: string | undefined): boolean {
  // A tracked response can be withdrawn or changed to whitespace in the log (#1392).
  return hasCellValue(field, log) || (field === 'response' && sent !== undefined && sent !== '');
}

function logStillHoldsSent(field: ImportField, log: string, sent: string, read: string | undefined): boolean {
  return sameCellText(field, log, sent) || (!!read && sameField(field, read, sent));
}

// A first response comes from the log exactly as written, including spaces and tabs (#1392).
function isFirstLogResponse(field: ImportField, log: string): boolean {
  return field === 'response' && hasCellValue(field, log);
}

function logCellAction(
  field: ImportField, app: string, log: string, sent: string | undefined, read: string | undefined,
): 'skip' | 'same' | 'take' | 'write' {
  // Team words the app cannot read still belong to the workbook (#1932).
  if ((field === 'status' || field === 'priority') && read === '' && hasCellValue(field, log)) return 'take';
  if (!hasCellValue(field, app) && sent === undefined) {
    return isFirstLogResponse(field, log) ? 'take' : 'skip';
  }
  if (logSaysSame(field, log, read ?? log, app)) return 'same';

  const stillSent = sent !== undefined && logStillHoldsSent(field, log, sent, read);
  if (!stillSent && hasLogEdit(field, log, sent)) {
    return 'take';
  }
  // High on a question that came in with no priority is the app's own default.
  if (field === 'priority' && !log.trim() && app === 'High' && sent === undefined) return 'skip';
  return 'write';
}

function noteLogTake(
  plan: LogWrite, questionId: string, field: ImportField, app: string, log: string, sent: string | undefined,
) {
  (plan.taken[questionId] ??= {})[field] = log;
  const appChanged = sent === undefined ? hasCellValue(field, app) : !sameField(field, app, sent);
  if (appChanged) (plan.displaced[questionId] ??= {})[field] = app;
}

type PlanRow = {
  row: number;
  source: string[];
  imported?: Record<string, unknown>;
  before: Readonly<Record<string, string>>;
  col: (field: ImportField) => number | null;
  cell: (source: string[], field: ImportField) => string;
  response?: string;
};

type WrittenCell = 'answer' | 'change';

function planLogCell(
  out: LogWrite, question: Question, row: PlanRow, field: ImportField, now: Record<string, string>,
): WrittenCell | undefined {
  const column = row.col(field);
  if (column == null) return;
  const log = row.cell(row.source, field);
  // A row keeps the number the workbook gave it.
  if (field === 'n') {
    if (log.trim()) now.n = log;
    return;
  }
  const app = (field === 'response' ? row.response : undefined) ?? cellValue(question, field);
  const read = row.imported ? String(row.imported[field] ?? '') : undefined;
  const action = logCellAction(field, app, log, row.before[field], read);
  if (action === 'skip') return;
  if (action === 'take') {
    noteLogTake(out, question.id, field, cellValue(question, field), log, row.before[field]);
  }
  now[field] = action === 'write' ? app : log;
  if (action !== 'write') return;
  out.steps.push({ kind: 'cell', row: row.row, col: column, value: app, ...dated(field) });
  return field === 'response' && !log.trim() ? 'answer' : 'change';
}

function planMatchedRow(out: LogWrite, question: Question, row: PlanRow) {
  const now: Record<string, string> = {};
  const written = new Set(FIELDS.map((field) => planLogCell(out, question, row, field, now)));
  out.sent[question.id] = now;
  if (written.has('answer')) out.answered++;
  else if (written.has('change')) out.updated++;
}

type NumberStyle = Pick<NonNullable<ReturnType<typeof numberParts>>, 'pre' | 'post'>;

function appendedValue(
  question: Question, field: ImportField, style: NumberStyle | null | undefined,
): string | number {
  if (field !== 'n') return cellValue(question, field);
  return style?.pre || style?.post ? `${style.pre}${question.n}${style.post}` : question.n;
}

function appendLogRow(
  out: LogWrite, table: LogTable, mapping: Mapping, row: number, question: Question,
  style: NumberStyle | null | undefined, response?: string,
) {
  const now: Record<string, string> = {};
  for (const field of FIELDS) {
    const column = mapping[field];
    const col = column == null ? null : table.cols[column];
    if (col == null) continue;
    const override = field === 'response' ? response : undefined;
    const value = override ?? appendedValue(question, field, style);
    if (value === '') continue;
    out.steps.push({ kind: 'cell', row, col, value, ...dated(field) });
    now[field] = String(value);
  }
  out.sent[question.id] = now;
}

function appendLogRows(
  out: LogWrite, table: LogTable, mapping: Mapping, fresh: Question[], responses?: ReadonlyMap<string, string>,
) {
  if (!fresh.length) return;
  // Keep the workbook's own numbering and append below its last used row.
  const style = table.rows.map((row) => numberParts(mappedCell(mapping, row, 'n'))).find((parts) => parts);
  const last = table.lastRow - 1;
  out.steps.push({ kind: 'rows', after: last, count: fresh.length });
  for (const [index, question] of fresh.sort((a, b) => a.n - b.n).entries()) {
    appendLogRow(out, table, mapping, last + 1 + index, question, style, responses?.get(question.id));
  }
  out.added = fresh.length;
}

/** Bring questions into the workbook using matchRows, comparing each cell with what the app last sent. */
export function logWrite(
  table: LogTable, mapping: Mapping, questions: Question[], sent: SentCells = new Map(),
  responses?: ReadonlyMap<string, string>,
): LogWrite {
  const rowOf = matchRows(table, mapping, questions, sent);
  const matchedRows = new Set(rowOf.values());
  const cell = mappedCell.bind(null, mapping);
  // A spacer can have whitespace or a stray number, but other workbook content must still be reported (#1932).
  const unread = table.rows.flatMap((row, index) => {
    if (matchedRows.has(index) || !row.some((value, column) => column !== mapping.n && value.trim())) return [];
    return [unreadLogRow(table, mapping, index, [])];
  });
  const out: LogWrite = {
    rowOf, unread, steps: [], added: 0, answered: 0, updated: 0, displaced: {}, sent: {}, taken: {},
  };
  const col = (field: ImportField) => {
    const column = mapping[field];
    return column == null ? null : table.cols[column] ?? null;
  };
  // A cell written another way ("11/12/2026", "Outstanding", "H") may still mean what the app holds.
  const imported = prepareImport(table.rows, mapping, table.rows.map((_, index) => index)).rows;
  const read = new Map(imported.map((row) => [row.line!, row as unknown as Record<string, unknown>]));
  for (const question of questions) {
    const index = rowOf.get(question.id);
    if (index === undefined) continue;
    planMatchedRow(out, question, {
      row: table.lines[index] - 1, source: table.rows[index], imported: read.get(index),
      before: sent.get(question.id) ?? {}, col, cell, response: responses?.get(question.id),
    });
  }
  appendLogRows(out, table, mapping, questions.filter((question) => !rowOf.has(question.id)), responses);
  return out;
}

/**
 * A question's cells as the log writes them, in the app's terms, as the import reads them: a status of "Outstanding" as
 * open, a date of 11/20/2026 as 2026-11-20. A cell the import cannot read stays as written. `today` settles a date
 * written without its year, as the import does.
 */
export function readLogCells(q: Question, cells: Record<string, string>, today?: string): Record<string, string> {
  const keys = Object.keys(cells) as ImportField[]; if (!keys.length) return {};
  const cols: ImportField[] = keys.includes('text') ? keys : [...keys, 'text'];   // a row is read only with its question
  const mapping = Object.fromEntries(IMPORT_FIELDS.map(([k]) => [k, cols.indexOf(k) < 0 ? null : cols.indexOf(k)])) as Mapping;
  const read = prepareImport([cols.map((k) => cells[k] ?? q.text)], mapping, [2], today ? { today } : {}).rows[0] as unknown as Record<string, unknown> | undefined;
  return Object.fromEntries(keys.map((k) => [k, read?.[k] == null || read[k] === '' && cells[k].trim() ? cells[k] : String(read[k])]));
}
/** whether a question's field already says `value` (in the app's terms, as readLogCells gives it); the words exactly as written */
export function holds(q: Question, k: string, value: string): boolean {
  const app = String((q as unknown as Record<string, unknown>)[k] ?? '');
  return k === 'status' || k === 'priority' || k === 'received' || k === 'responded'
    ? app.toLowerCase() === value.trim().toLowerCase()
    : sameCellText(k, app, value);
}
