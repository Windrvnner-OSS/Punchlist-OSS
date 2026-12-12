/**
 * What the app writes back into the deal's Q&A log. The log stays the person's own file, in its own
 * format, columns and look, and is kept up to date as an IB Q&A log is: every column it has is filled in
 * from the app. An empty cell takes the app's value, if it has one; nothing is made up. A filled cell the app changed since
 * it last wrote it is updated, but not one someone else changed in the log since: theirs stands, and any difference
 * in the text counts as a change. Questions the log lacks get rows of their own at the end. The app adds no columns.
 */
import { plainCited } from './citedValue';
import { isNameField, namesMatch } from './names';
import { QuestionStatus, type Question, type UnreadLogRow } from './model';
import type { ReadTable, SheetEdit } from './sheets';
import {
  hasLogContent, prepareImport, mappedCell, sameText, STATUS_LABEL, workbookNumber,
  type Mapping, type ImportField, type ImportRow, responseOrigin, RESPONSE_ORIGIN, sameWords,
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
export function cellValue(q: Question, k: ImportField): string {
  if (k === 'response') return plainCited(q.response);
  if (k === 'status') return STATUS_LABEL[q.status] ?? '';
  if (k === 'n') return String(q.n);
  return String(q[k] ?? '');
}

export type UnreadLogCell = UnreadLogRow['cells'][number];

type LogRows = Pick<ReadTable, 'rows'> & Partial<Pick<ReadTable, 'columns'>>;
type LogTable = LogRows & Pick<ReadTable, 'lines' | 'cols' | 'lastRow'>;

// #2259: Only the unique export heading, never a column selected for another field.
function originColumn({ columns }: LogRows, mapping: Mapping) {
  const index = columns?.indexOf(RESPONSE_ORIGIN) ?? -1;
  if (index < 0 || columns?.lastIndexOf(RESPONSE_ORIGIN) !== index || Object.values(mapping).includes(index)) {
    return undefined;
  }
  return index;
}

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
  /** Comparison values for the next update, including dates settled by neighboring rows (#2257). */
  sent: Record<string, Record<string, string>>;
  /**
   * Cells only the log changed, including a first response where the app has none. The app takes these as the latest.
   * By question id and field, what the log says. Not written, and not in `kept`.
   */
  taken: Record<string, Record<string, string>>;
  /** The same edits in app terms, settled with the whole workbook (#2257). */
  set: Record<string, Record<string, string>>;
}

/**
 * The import's exact wording and sender lookup, preferring the row's number. The wording and sender the app last
 * wrote also count, so an app correction stays on the same row (#1932).
 */
export function matchRows(
  table: Pick<ReadTable, 'rows'>, mapping: Mapping, questions: Question[], sent: SentCells = new Map(),
): Map<string, number> {
  return matchPreparedRows(prepareLogRows(table.rows, mapping), questions, sent);
}

function prepareLogRows(rows: string[][], mapping: Mapping) {
  return prepareImport(rows, mapping, rows.map((_, index) => index)).rows;
}

function matchPreparedRows(rows: ImportRow[], questions: Question[], sent: SentCells) {
  const senders = [(q: Question) => q.askedBy, (q: Question) => sent.get(q.id)?.askedBy ?? ''];
  const lastRow = sent.size ? (q: Question) => lastWrittenRow(sent.get(q.id)) : undefined;
  const matched = matchQuestions(rows, [questions], senders, lastRow);
  return new Map([...matched].map(([index, id]) => [id, rows[index].line!]));
}

/** Use the workbook's own number with its last-written wording (#1932). */
function lastWrittenRow(sent: Readonly<Record<string, string>> | undefined) {
  if (!sent?.text) return undefined;
  return { text: sent.text, n: workbookNumber(sent.n ?? '') };
}

export function unreadLogRow(table: LogTable, mapping: Mapping, index: number, cells: UnreadLogCell[]): UnreadLogRow {
  return { row: table.lines[index], text: mappedCell(mapping, table.rows[index], 'text'), cells };
}

/**
 * When adopting a log, track only cells that already agree with the app.
 */
export function logHolds({ rows }: Pick<ReadTable, 'rows'>, mapping: Mapping, questions: Question[]): LogWrite['sent'] {
  const width = Math.max(0, ...rows.map((row) => row.length));
  const cols = Array.from({ length: width }, (_, index) => index);
  const lines = rows.map((_, index) => index + 2);
  const plan = logWrite({ rows, cols, lines, lastRow: rows.length + 1 }, mapping, questions);
  const out: Record<string, Record<string, string>> = {};
  for (const [id, i] of plan.rowOf) {
    const now: Record<string, string> = {};
    for (const field of FIELDS) {
      const column = mapping[field];
      // A proposed take has yet to reach the app, so this import does not establish a shared value.
      if (column == null || plan.taken[id]?.[field] !== undefined) continue;
      const cell = mappedCell(mapping, rows[i], field);
      const value = plan.sent[id][field];
      if (hasCellValue(field, cell) && value !== undefined) now[field] = value;
    }
    out[id] = now;
  }
  return out;
}

// A Response can contain only spaces, tabs or a workbook control character (#1392).
function hasCellValue(field: string, value: string): boolean {
  return field === 'response' || field === 'text' ? value !== '' : !!value.trim();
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

function logStillHoldsSent(field: ImportField, log: string, sent: string, read: string): boolean {
  return sameCellText(field, log, sent) || (!!read && sameField(field, read, sent));
}

// A first response comes from the log exactly as written, including spaces and tabs (#1392).
function isFirstResponseField(field: ImportField, log: string): boolean {
  return (field === 'response' || field === 'respondedBy') && hasCellValue(field, log);
}

function logCellAction(
  field: ImportField, app: string, log: string, sent: string | undefined, read: string,
): 'skip' | 'same' | 'take' | 'write' {
  // Team words the app cannot read still belong to the workbook (#1932).
  if ((field === 'status' || field === 'priority') && read === '' && hasCellValue(field, log)) return 'take';
  if (!hasCellValue(field, app) && sent === undefined) {
    return isFirstResponseField(field, log) ? 'take' : 'skip';
  }
  if (logSaysSame(field, log, read, app)) return 'same';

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
  imported: ImportRow;
  origin?: { index: number; col: number };
  before: Readonly<Record<string, string>>;
  col: (field: ImportField) => number | null;
  cell: (source: string[], field: ImportField) => string;
};

type WrittenCell = 'answer' | 'response' | 'change';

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
  const app = cellValue(question, field);
  const read = row.imported[field];
  const sent = row.before[field];
  const action = logCellAction(field, app, log, sent, read);
  if (action === 'skip') return;
  const interpreted = read || log;
  if (action === 'take') {
    noteLogTake(out, question.id, field, app, log, sent);
    const set = out.set[question.id] ??= {};
    set[field] = interpreted;
    // #2258: Credit the worksheet author independently of edits to the responder field.
    if (field === 'response') set.responseAuthor = row.imported.respondedBy;
  }
  now[field] = action === 'write' ? app : interpreted;
  if (action !== 'write') return;
  out.steps.push({ kind: 'cell', row: row.row, col: column, value: app, ...dated(field) });
  if (field !== 'response') return 'change';
  return log.trim() ? 'response' : 'answer';
}

/** An unusable response withdrawal must not block the other cells on an Answered question (#1932). */
export function canTakeLogResponse(question: Question, response: string, status: string | undefined): boolean {
  if (response.trim() || question.status !== 'answered') return true;
  const nextStatus = QuestionStatus.safeParse(status);
  return nextStatus.success && nextStatus.data !== 'answered';
}

// #2259: Project the export label only when a response changes in the app or workbook.
function planOrigin(out: LogWrite, question: Question, row: PlanRow, written: Set<WrittenCell | undefined>) {
  if (!row.origin) return false;
  const { response, status } = out.set[question.id] ?? {};
  const taking = response !== undefined && canTakeLogResponse(question, response, status);
  if (!taking && !written.has('answer') && !written.has('response')) return false;
  const { index, col } = row.origin;
  const current = row.source[index] ?? '';
  const reworded = taking && !sameWords(response, plainCited(question.response));
  const origin = reworded ? '' : responseOrigin(question);
  if (current === origin) return false;
  out.steps.push({ kind: 'cell', row: row.row, col, value: origin });
  return true;
}

function planMatchedRow(out: LogWrite, question: Question, row: PlanRow) {
  const now: Record<string, string> = {};
  const written = new Set(FIELDS.map((field) => planLogCell(out, question, row, field, now)));
  if (planOrigin(out, question, row, written)) written.add('change');
  out.sent[question.id] = now;
  if (written.has('answer')) out.answered++;
  else if (written.has('change') || written.has('response')) out.updated++;
}

type NumberStyle = Pick<NonNullable<ReturnType<typeof numberParts>>, 'pre' | 'post'>;

function appendedValue(
  question: Question, field: ImportField, style: NumberStyle | null | undefined,
): string | number {
  if (field !== 'n') return cellValue(question, field);
  return style?.pre || style?.post ? `${style.pre}${question.n}${style.post}` : question.n;
}

function appendLogRows(out: LogWrite, table: LogTable, mapping: Mapping, fresh: Question[]) {
  if (!fresh.length) return;
  // Keep the workbook's own numbering and append below its last used row.
  const style = table.rows.map((row) => numberParts(mappedCell(mapping, row, 'n'))).find((parts) => parts);
  const last = table.lastRow - 1;
  const origin = originColumn(table, mapping);
  out.steps.push({ kind: 'rows', after: last, count: fresh.length });
  for (const [index, question] of fresh.sort((a, b) => a.n - b.n).entries()) {
    const now: Record<string, string> = {};
    for (const field of FIELDS) {
      const column = mapping[field];
      const col = column == null ? null : table.cols[column];
      if (col == null) continue;
      const value = appendedValue(question, field, style);
      if (value === '') continue;
      out.steps.push({ kind: 'cell', row: last + 1 + index, col, value, ...dated(field) });
      now[field] = String(value);
    }
    const label = responseOrigin(question);
    if (origin !== undefined && label) {
      out.steps.push({ kind: 'cell', row: last + 1 + index, col: table.cols[origin], value: label });
    }
    out.sent[question.id] = now;
  }
  out.added = fresh.length;
}

/** Bring questions into the workbook using matchRows, comparing each cell with what the app last sent. */
export function logWrite(
  table: LogTable, mapping: Mapping, questions: Question[], sent: SentCells = new Map(),
): LogWrite {
  const imported = prepareLogRows(table.rows, mapping);
  const rowOf = matchPreparedRows(imported, questions, sent);
  const matchedRows = new Set(rowOf.values());
  const cell = mappedCell.bind(null, mapping);
  const unread = table.rows.flatMap((row, index) => {
    if (matchedRows.has(index) || !hasLogContent(row, mapping.text, mapping.n)) return [];
    return [unreadLogRow(table, mapping, index, [])];
  });
  const out: LogWrite = {
    rowOf, unread, steps: [], added: 0, answered: 0, updated: 0, displaced: {}, sent: {}, taken: {}, set: {},
  };
  const col = (field: ImportField) => {
    const column = mapping[field];
    return column == null ? null : table.cols[column] ?? null;
  };
  const indexOfOrigin = originColumn(table, mapping);
  const origin = indexOfOrigin === undefined ? undefined : { index: indexOfOrigin, col: table.cols[indexOfOrigin] };
  const read = new Map(imported.map((row) => [row.line!, row]));
  for (const question of questions) {
    const index = rowOf.get(question.id);
    if (index === undefined) continue;
    planMatchedRow(out, question, {
      row: table.lines[index] - 1, source: table.rows[index], imported: read.get(index)!,
      before: sent.get(question.id) ?? {}, col, cell, origin,
    });
  }
  appendLogRows(out, table, mapping, questions.filter((question) => !rowOf.has(question.id)));
  return out;
}

/** Whether the question holds the interpreted workbook value. */
export function holds(q: Question, k: string, value: string): boolean {
  const app = k === 'response' ? plainCited(q.response) : String((q as unknown as Record<string, unknown>)[k] ?? '');
  return k === 'status' || k === 'priority' || k === 'received' || k === 'responded'
    ? app.toLowerCase() === value.trim().toLowerCase()
    : sameCellText(k, app, value);
}
