import { isNameField, namesMatch } from './names';
/**
 * What the app writes back into the deal's Q&A log. The log stays the person's own file, in its own
 * format, columns and look, and is kept up to date as an IB Q&A log is: every column it has is filled in
 * from the app. An empty cell takes the app's value, if it has one; nothing is made up. A filled cell the app changed since
 * it last wrote it is updated, but not one someone else changed in the log since: theirs stands, and any difference
 * in the text counts as a change. Questions the log lacks get rows of their own at the end. The app adds no columns.
 */
import type { Question } from './model';
import type { ReadTable, SheetEdit } from './sheets';
import { prepareImport, IMPORT_FIELDS, sameText, type Mapping, type ImportField } from './importExport';
import { matchQuestions } from './qaMatch';

/** every field the app keeps up to date in the log, where the log has a column for it */
export const FIELDS: ImportField[] = [
  'n', 'text', 'askedBy', 'received', 'workstream', 'priority', 'status', 'response', 'respondedBy', 'responded',
];
const STATUS_LABEL: Record<Question['status'], string> = { open: 'Open', answered: 'Answered', closed: 'Closed' };
/** a date field's step says so, so a workbook gets a real date in the column's own format */
const dated = (k: ImportField) => (k === 'received' || k === 'responded' ? { date: true as const } : {});
/** a question's value for a field, as the app writes it */
export function cellValue(q: Question, k: ImportField): string { return k === 'status' ? STATUS_LABEL[q.status] ?? '' : k === 'n' ? String(q.n) : String((q as unknown as Record<string, unknown>)[k] ?? ''); }

export interface LogWrite {
  steps: SheetEdit[];
  /** questions given a row of their own at the end of the log */
  added: number;
  /** log rows given a response they did not have */
  answered: number;
  /** log rows with a cell brought up to date */
  updated: number;
  /** questions with a cell someone changed in the log since the app wrote it: theirs is left as it is */
  kept: number[];
  /** those cells' fields, by question id */
  keptFields: Record<string, ImportField[]>;
  /** what those cells say in the log, by question id and field: what a person is shown, and keeps or takes */
  keptText: Record<string, Record<string, string>>;
  /** what the log holds of the app's after these steps, by question id and field: what was written, a cell that already said
   * the same (as the log writes it), and for a cell kept as someone wrote it, what the app had sent before. The next update's `sent`. */
  sent: Record<string, Record<string, string>>;
  /**
   * Cells only the log changed, including a first response where the app has none. The app takes these as the latest.
   * By question id and field, what the log says. Not written, and not in `kept`.
   */
  taken: Record<string, Record<string, string>>;
}

/** a log's question number as it is written ("Q4", "4.", "#004", "A-4"): what comes before the number, the number, and what after */
export const numberParts = (v: string) => {
  const m = /^\s*(\D*?)0*(\d+)\s*([.)]?)\s*$/.exec(v);
  return m ? { pre: m[1], n: +m[2], post: m[3] } : null;
};
/**
 * Which row of the log stands for each question, by question id: the row's index in `table.rows`. The import's own
 * lookup (`matchQuestions`, #1080), with each row's number as the log writes it ("Q4", "4.", "#004"). After a
 * question's own sender, the sender the app last wrote for it (`sent`) still counts, so a party a person corrects in
 * the app keeps its row.
 */
export function matchRows(table: Pick<ReadTable, 'rows'>, mapping: Mapping, questions: Question[], sent: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map()): Map<string, number> {
  const cell = (r: string[], k: ImportField) => (mapping[k] == null ? '' : String(r[mapping[k]!] ?? ''));
  // a row with no question in it (a heading's spacer, a blank line) stands for none; `at` keeps each row's place
  const at = table.rows.flatMap((r, i) => (cell(r, 'text').trim() ? [i] : []));
  const rows = at.map((i) => {
    const r = table.rows[i];
    return { n: numberParts(cell(r, 'n'))?.n ?? null, text: cell(r, 'text'), askedBy: cell(r, 'askedBy') };
  });
  const lastSent = (q: Question) => sent.get(q.id)?.askedBy ?? '';
  const matched = matchQuestions(rows, [questions], [(q) => q.askedBy, lastSent]);
  return new Map([...matched].map(([idx, id]) => [id, at[idx]]));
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
  for (const [id, i] of matchRows(table, mapping, questions)) {
    const now: Record<string, string> = {};
    for (const [field, value] of Object.entries(w.sent[id] ?? {})) {
      const column = mapping[field as ImportField];
      // A proposed take has yet to reach the app, so this import does not establish a shared value.
      if (field === 'n' || column == null || w.taken[id]?.[field] !== undefined) continue;
      const cell = String(rows[i][column] ?? '');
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
): 'skip' | 'same' | 'take' | 'keep' | 'write' {
  if (!hasCellValue(field, app) && sent === undefined) {
    return isFirstLogResponse(field, log) ? 'take' : 'skip';
  }
  if (logSaysSame(field, log, read ?? log, app)) return 'same';

  const stillSent = sent !== undefined && logStillHoldsSent(field, log, sent, read);
  if (!stillSent && hasLogEdit(field, log, sent)) {
    const appUnchanged = sent !== undefined && (sameCellText(field, app, sent) || sameField(field, app, sent));
    return appUnchanged ? 'take' : 'keep';
  }
  // High on a question that came in with no priority is the app's own default.
  if (field === 'priority' && !log.trim() && app === 'High' && sent === undefined) return 'skip';
  return 'write';
}

/**
 * The steps that bring `questions` into the log `table` was read from. A question is the log's row with the same words,
 * failing that the row with its number; each row stands for one question. `mapping` gives each field's column in `table`.
 * `sent`: what the app last wrote into the log, by question id and field.
 */
export function logWrite(table: Pick<ReadTable, 'rows' | 'lines' | 'cols' | 'lastRow'>, mapping: Mapping, questions: Question[], sent: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map()): LogWrite {
  const col = (k: ImportField) => (mapping[k] == null ? null : table.cols[mapping[k]!] ?? null);
  const cell = (r: string[], k: ImportField) => (mapping[k] == null ? '' : String(r[mapping[k]!] ?? ''));
  const out: LogWrite = { steps: [], added: 0, answered: 0, updated: 0, kept: [], keptFields: {}, keptText: {}, sent: {}, taken: {} };
  const rowOf = matchRows(table, mapping, questions, sent);
  const fresh = questions.filter((q) => !rowOf.has(q.id));
  // new rows are numbered as the log numbers its own: "Q4", "4.", "#4" or plain 4
  const style = table.rows.map((r) => numberParts(cell(r, 'n'))).find((x) => x) ?? { pre: '', post: '' };
  // each row as the import reads it (dates, statuses and priorities in the app's terms), so a cell written another way
  // ("11/12/2026", "Outstanding", "H") that says what the app holds is not taken for a change
  const read = new Map(prepareImport(table.rows, mapping, table.rows.map((_, i) => i)).rows.map((r) => [r.line!, r] as const));
  for (const q of questions) {
    const i = rowOf.get(q.id); if (i === undefined) continue;
    const imported = read.get(i) as unknown as Record<string, unknown> | undefined;
    const r = table.rows[i]; const before = sent.get(q.id) ?? {}; const now: Record<string, string> = {}; let filled = false, changed = false, theirs = false;
    for (const k of FIELDS) {
      const c = col(k); if (c == null) continue; const v = cellValue(q, k); const has = cell(r, k);
      if (k === 'n') { if (has.trim()) now.n = has; continue; }                       // a row keeps the number the log gave it
      const readValue = imported ? String(imported[k] ?? '') : undefined;
      const action = logCellAction(k, v, has, before[k], readValue);
      if (action === 'skip') continue;
      if (action === 'same' || action === 'take') {
        if (action === 'take') (out.taken[q.id] ??= {})[k] = has;
        now[k] = has;
        continue;
      }
      if (action === 'keep') {
        theirs = true;
        (out.keptFields[q.id] ??= []).push(k);
        (out.keptText[q.id] ??= {})[k] = has;
        if (before[k] !== undefined) now[k] = before[k];
        continue;
      }
      out.steps.push({ kind: 'cell', row: table.lines[i] - 1, col: c, value: v, ...dated(k) }); now[k] = v;
      if (k === 'response' && !has.trim()) filled = true; else changed = true;
    }
    out.sent[q.id] = now;
    if (filled) out.answered++; else if (changed) out.updated++;
    if (theirs) out.kept.push(q.n);
  }
  if (fresh.length) {
    const last = table.lastRow - 1;                                                   // new rows go below the last row the log uses, styled like it
    out.steps.push({ kind: 'rows', after: last, count: fresh.length });
    fresh.sort((a, b) => a.n - b.n).forEach((q, j) => {
      const now: Record<string, string> = {};
      for (const k of FIELDS) { const c = col(k); const v = k === 'n' ? (style.pre || style.post ? `${style.pre}${q.n}${style.post}` : q.n) : cellValue(q, k); if (c != null && v !== '') { out.steps.push({ kind: 'cell', row: last + 1 + j, col: c, value: v, ...dated(k) }); now[k] = String(v); } }
      out.sent[q.id] = now;
    });
    out.added = fresh.length;
  }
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
