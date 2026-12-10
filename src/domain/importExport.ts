/**
 * Spreadsheet import and export, as pure functions over plain tables. Reading and
 * writing the file format itself is the SpreadsheetCodec port's job (LibreOffice in the app).
 */
import type { Question, Finding, QuestionStatus, Source } from './model';
import { localYmd } from './model';
import { CitedBody, CitedValue, plainCited } from './citedValue';
import { chained } from './errors';
import { numberParts } from './questionNumber';
import { isRealDate } from './model';
import { AI_LABEL, control } from '../control';
import { oneLine } from './whitespace';

export const IMPORT_FIELDS = [
  ['n', 'Number'],
  ['text', 'Question'],
  ['askedBy', 'Submitted by'],
  ['received', 'Received'],
  ['workstream', 'Workstream'],
  ['priority', 'Priority'],
  ['response', 'Response'],
  ['respondedBy', 'Responded by'],
  ['responded', 'Date responded'],
  ['status', 'Status'],
] as const;
export type ImportField = typeof IMPORT_FIELDS[number][0];
export type Mapping = Record<ImportField, number | null>;

export function mappedCell(mapping: Mapping, row: string[], field: ImportField): string {
  const column = mapping[field];
  return column == null ? '' : String(row[column] ?? '');
}

/**
 * Which row of a sheet holds the column headings. A log often sits under a title and some padding, so this is the first
 * row, anywhere in the sheet, with a heading we recognize as the question column; failing that the first row. It is a
 * starting point only: the import preview reports it, and the person can change it.
 */
export function findHeaderRow(table: string[][]): number {
  const headingRow = table.findIndex((row) => suggestMapping(row).text != null);
  return headingRow < 0 ? 0 : headingRow;
}

/** a column heading with capitals, spaces and punctuation set aside, as the known headings are compared */
const headingKey = (heading: string) => String(heading ?? '').toLowerCase().replace(/[^a-z#]/g, '');

/**
 * The columns headed only "Date". The heading does not say whose date it is, so suggestMapping leaves them out and the
 * layout model settles them from the sheet's contents (`settleDateColumns` in app/transfer.ts).
 */
export const bareDateColumns = (columns: string[]): number[] =>
  columns.flatMap((heading, index) => (headingKey(heading) === 'date' ? [index] : []));

export function suggestMapping(columns: string[]): Mapping {
  const find = (...keys: string[]) => {
    const i = columns.findIndex((c) => keys.includes(headingKey(c)));
    return i < 0 ? null : i;
  };
  const respondedBy = [
    'respondedby', 'answeredby', 'respondent', 'responder', 'repliedby', 'responseby', 'responsefrom', 'answerby',
    'answerfrom', 'replyby', 'replyfrom', 'respondingparty', 'respondingfirm', 'respondentfirm', 'responderfirm',
  ];
  return {
    n: find('#', 'no', 'number', 'num', 'q', 'qno', 'ref', 'id'),
    text: find('question', 'questions', 'questiontext', 'query', 'request', 'item'),
    askedBy: find('submittedby', 'from', 'firm', 'askedby', 'raisedby', 'requester', 'source'),
    received: find('received', 'datereceived', 'dateraised', 'raised', 'asked'),
    workstream: find('workstream', 'category', 'area', 'topic'),
    priority: find('priority', 'prio', 'urgency'),
    response: find('response', 'answer', 'reply', 'sponsorresponse'),
    respondedBy: find(...respondedBy),
    responded: find('dateresponded', 'responded', 'dateanswered', 'answered', 'responsedate'),
    status: find('status', 'state'),
  };
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november',
  'december',
];
/** a month written as a word: its full name or first three letters (and "sept"), as Excel takes it; no other */
const monthOf = (word: string): number | undefined => {
  const w = word.toLowerCase();
  const i = MONTHS.findIndex((m) => m === w || m.slice(0, 3) === w || (m === 'september' && w === 'sept'));
  return i < 0 ? undefined : i + 1;
};
const ymd = (y: number, m: number, d: number) => { const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; return isRealDate(s) ? s : null; };

/** a two-digit year as Excel reads one typed in a cell: 00–29 are 2000–2029, 30–99 are 1930–1999 */
const fullYear = (y: string) => (y.length === 4 ? +y : +y < 30 ? 2000 + +y : 1900 + +y);
/** a time after a date ("12:00:00", "3:30 PM"), as a date-and-time cell reads */
const TIME = /[ T]+([01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:\s*[AaPp]\.?[Mm]\.?)?$/;

/**
 * Every way a date cell can be read: [''] for blank, [] when it is not a real calendar date, one date, or for a numeric
 * date valid both ways ("02.11.2026") the month-first reading then the day-first one. prepareImport chooses between the two.
 */
function dateReadings(v: unknown): string[] {
  const one = (d: string | null) => (d === null ? [] : [d]);
  const s0 = String(v ?? '').trim(); if (!s0) return [''];
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s0))) return one(ymd(+m[1], +m[2], +m[3]));
  const s = s0.replace(TIME, '');
  if ((m = /^(\d{4})([\/.])(\d{1,2})\2(\d{1,2})$/.exec(s))) return one(ymd(+m[1], +m[3], +m[4]));   // year first: 2026/11/02
  if ((m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4}|\d{2})$/.exec(s))) { const a = +m[1], b = +m[2], y = fullYear(m[3]); if (a > 12 && b <= 12) return one(ymd(y, b, a)); if (a <= 12 && b <= 12 && a !== b) return [ymd(y, a, b)!, ymd(y, b, a)!]; return one(ymd(y, a, b)); }
  const day = String.raw`(\d{1,2})(?:st|nd|rd|th)?`; const sep = String.raw`[\s,\-]+`;
  if ((m = new RegExp(`^([A-Za-z]{3,9})\\.?${sep}${day}${sep}(\\d{4}|\\d{2})$`, 'i').exec(s))) {
    const mo = monthOf(m[1]);
    return one(mo ? ymd(fullYear(m[3]), mo, +m[2]) : null);
  }
  if ((m = new RegExp(`^${day}${sep}([A-Za-z]{3,9})\\.?${sep}(\\d{4}|\\d{2})$`, 'i').exec(s))) {
    const mo = monthOf(m[2]);
    return one(mo ? ymd(fullYear(m[3]), mo, +m[1]) : null);
  }
  return [];
}

export interface ImportRow {
  /** the row's line in the file, header being line 1 */
  line?: number;
  n: number | null;
  text: string;
  askedBy: string;
  received: string;
  workstream: string;
  priority: '' | 'High' | 'Medium' | 'Low';
  response: string;
  respondedBy: string;
  responded: string;
  status: QuestionStatus | '';
  cells?: Record<string, string>;
  columns?: Question['importedColumns'];
}
interface SkippedRow {
  line: number;
  cells: NonNullable<ImportRow['columns']>;
}

interface Prepared {
  rows: ImportRow[];
  skipped: number;
  skippedRows: SkippedRow[];
  badDates: number;
  unknownValues: number;
  /** Each unread cell or skipped row, with its source line. */
  unread: string[];
}

const PRIORITY = new Map<string, ImportRow['priority']>([
  ['high', 'High'], ['medium', 'Medium'], ['low', 'Low'],
]);
const STATUS = new Map<string, QuestionStatus>([
  ['open', 'open'], ['outstanding', 'open'], ['answered', 'answered'], ['closed', 'closed'],
]);

function noteUnknownValue(
  prepared: Prepared,
  unread: (field: ImportField, raw: string) => void,
  field: 'priority' | 'status',
  value: string,
  known: ReadonlyMap<string, string>,
): void {
  if (!value || known.has(value.toLowerCase())) return;
  prepared.unknownValues++;
  unread(field, value);
}

type PrepareOptions = { today?: string; headings?: string[]; columnPositions?: number[] };

/** Read non-blank cells in column order, preserving the file's headings and values (#1779). */
function readColumns(
  source: string[], headings: string[], mapped?: ReadonlySet<number | null>,
): NonNullable<ImportRow['columns']> {
  return source.flatMap((value, index) => value.trim() && !mapped?.has(index)
    ? [{ heading: headings[index] ?? '', value }]
    : []);
}

/** Keep the original cells of a row that has no question (#1779). */
function noteSkippedRow(prepared: Prepared, source: string[], line: number, options: PrepareOptions): void {
  const raw = readColumns(source, options.headings ?? []);
  prepared.skippedRows.push({ line, cells: raw });
  if (!raw.length) return;
  const labels = source.map((_, index) => {
    const heading = options.headings?.[index];
    return heading || String((options.columnPositions?.[index] ?? index) + 1);
  });
  const display = readColumns(source, labels).map(({ heading, value }) => `${heading}: ${value}`);
  prepared.unread.push(`Row ${line} (no question) ${display.join('; ')}`);
}

/** The row's Number, Priority, Status, Received and Responded cells as written, when not blank (#1779). */
function rawCellsOf(source: string[], get: (row: string[], key: ImportField) => string): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const field of ['n', 'priority', 'status', 'received', 'responded'] as const) {
    const raw = get(source, field);
    if (raw.trim()) cells[field === 'n' ? 'number' : field] = raw;
  }
  return cells;
}

/** Keep the original number, mapped cells, and unmapped cells in the import record (#1779). */
function keepRawCells(
  prepared: Prepared, table: string[][], get: (row: string[], key: ImportField) => string,
  mapping: Mapping, options: PrepareOptions, lines?: number[],
): void {
  let index = 0;
  const { headings } = options;
  const mapped = new Set(Object.values(mapping));
  for (const [at, source] of table.entries()) {
    if (!get(source, 'text')) {
      noteSkippedRow(prepared, source, lines?.[at] ?? at + 2, options);
      continue;
    }
    const row = prepared.rows[index++];
    const cells = rawCellsOf(source, get);
    if (Object.keys(cells).length) row.cells = cells;
    if (headings) {
      const columns = readColumns(source, headings, mapped);
      if (columns.length) row.columns = columns;
    }
  }
  // in row order, as the file reads; the sort keeps each row's own order
  sortUnreadImportCells(prepared.unread);
}

const fieldName = (field: ImportField) => IMPORT_FIELDS.find(([key]) => key === field)?.[1] ?? field;
export function unreadImportCell(line: number, field: ImportField, value: string): string {
  return `Row ${line} ${fieldName(field)}: ${value}`;
}

export function sortUnreadImportCells(unread: string[]): string[] {
  return unread.sort((left, right) => +left.split(' ')[1] - +right.split(' ')[1]);
}

type DateCell = { raw: string; readings: string[]; done: (d: string) => void; bad: () => void };

/**
 * Apply a column mapping to a raw table. Rows without a question are skipped and counted; so are values that could not be read.
 * The question and response are kept exactly as written, spaces and line breaks included, so the app's own export comes
 * back unchanged, and so are the names and the workstream: each is kept whole, as its cell gives it. The values that are
 * read as something else (number, dates, priority, status) ignore the spaces around them. A question of only spaces
 * is a question, as one made in the app can be.
 * A numeric date valid both ways is settled by context, not by one format per file or column:
 * first the row's other date (a question is received before it is responded to), then the nearest settled dates above
 * and below it in its column (logs mostly run in date order: the reading between them, else the one much nearer them),
 * then no date after today. Unsettled, it is left blank and
 * counted as not read. A workbook's real date cells reach here as YYYY-MM-DD (see convert.ts), so only typed dates are in doubt.
 */
export function prepareImport(
  table: string[][], mapping: Mapping, lines?: number[], o: PrepareOptions = {},
): Prepared {
  const today = o.today ?? localYmd(new Date().toISOString());
  const get = mappedCell.bind(null, mapping);
  // a value read as a number, date, priority or status is read without control characters; text is
  // kept whole
  const read = (r: string[], k: ImportField) => (
    get(r, k).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  );
  const out: Prepared = { rows: [], skipped: 0, skippedRows: [], badDates: 0, unknownValues: 0, unread: [] };
  const cells: Record<'received' | 'responded', DateCell[]> = { received: [], responded: [] };
  for (const [at, r] of table.entries()) {
    const text = get(r, 'text'); if (!text) { out.skipped++; continue; }
    const line = lines?.[at] ?? at + 2;
    const unread = (k: ImportField, v: string) => out.unread.push(unreadImportCell(line, k, v));
    const date = (k: 'received' | 'responded') => {
      const raw = read(r, k);
      const c = {
        raw,
        readings: dateReadings(raw),
        done: (d: string) => { row[k] = d; },
        bad: () => { out.badDates++; unread(k, raw); },
      };
      cells[k].push(c);
      return c;
    };
    const pr = read(r, 'priority').trim();
    const st = read(r, 'status').trim();
    // the app numbers past Q999999, so a 7-digit number it exported reads back
    const written = numberParts(read(r, 'n'));
    const n = written && written.n > 0 && written.n <= 999999999 ? written.n : null;
    // the workstream as the log writes it, capitals included: never put into the app's spelling (#1059)
    const ws = get(r, 'workstream');
    noteUnknownValue(out, unread, 'priority', pr, PRIORITY);
    noteUnknownValue(out, unread, 'status', st, STATUS);
    // names and workstream are kept whole, as the cell gives them
    const row: ImportRow = {
      n, text, askedBy: get(r, 'askedBy'), received: '', workstream: ws,
      priority: PRIORITY.get(pr.toLowerCase()) ?? '', response: get(r, 'response'),
      respondedBy: get(r, 'respondedBy'), responded: '', status: STATUS.get(st.toLowerCase()) ?? '', line,
    };
    out.rows.push(row);
    const rec = date('received'), res = date('responded');
    // the row's other date: keep the readings that leave received on or before responded
    if (rec.readings.length > 1 || res.readings.length > 1) {
      const fits = (x: string, y: string) => !x || !y || x <= y;
      const a = rec.readings.filter((x) => res.readings.some((y) => fits(x, y))), b = res.readings.filter((y) => rec.readings.some((x) => fits(x, y)));
      if (a.length) rec.readings = a; if (b.length) res.readings = b;
    }
  }
  for (const col of [cells.received, cells.responded]) {
    // the nearest dates above and below that are already settled, as they stood after the row's own check
    const settled = col.map((c) => (c.readings.length === 1 && c.readings[0] ? c.readings[0] : ''));
    for (const [i, c] of col.entries()) {
      if (c.readings.length < 2) continue;
      const above = settled.slice(0, i).reverse().find(Boolean), below = settled.slice(i + 1).find(Boolean);
      const near = c.readings.filter((x) => (!above || above <= x) && (!below || x <= below));
      // both fit (or neither): the one much nearer the dates around it, as a log in date order would have it
      const days = (x: string) => Math.min(...[above, below].filter((y): y is string => !!y).map((y) => Math.abs(Date.parse(x) - Date.parse(y)) / 864e5));
      const [a, b] = (near.length ? near : c.readings).map((x) => ({ x, d: days(x) })).sort((p, q) => p.d - q.d);
      if (near.length === 1) c.readings = near;
      else if (b && (above || below) && a.d * 2 < b.d) c.readings = [a.x];
      else { const past = c.readings.filter((x) => x <= today); if (past.length === 1) c.readings = past; }
    }
    for (const c of col) { if (c.readings.length === 1) c.done(c.readings[0]); else c.bad(); }
  }
  keepRawCells(out, table, get, mapping, o, lines);
  return out;
}

/**
 * Comparison forms for text supplied by a spreadsheet reader. Some formats keep a line break as LF and omit
 * characters they cannot store or replace them with a space. This is import comparison, not write read-back.
 */
export const fileForms = (text: string) => [' ', ''].map((control) => text.replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, control));
/** Two texts that are the same as a file holds them (`fileForms`): an import does not count that as a change. */
export const sameText = (a: string, b: string) => {
  if (a === b) return true;
  const [x, y] = [fileForms(a), fileForms(b)];
  return x[0] === y[0] || x[1] === y[1];
};
/** Two texts with the same words, differing at most in their spaces and line breaks. */
export const sameWords = (a: string, b: string) => oneLine(a) === oneLine(b);

const longDate = (iso: string) => iso.slice(0, 10); // UTC calendar date, written YYYY-MM-DD
export const STATUS_LABEL: Record<QuestionStatus, string> = { open: 'Open', answered: 'Answered', closed: 'Closed' };

/** The response as written to the person's log, preserving literal wording (#2062). */
export function loggedResponse({ response }: Pick<Question, 'response'>): string {
  return plainCited(response);
}

export function responseOrigin(question: Question): string {
  const provenance = question.provenance;
  if (!provenance || !loggedResponse(question).trim()) return '';
  if (provenance.origin === 'ai') return `${AI_LABEL} draft, accepted on ${longDate(provenance.at)}`;
  if (provenance.origin === 'chat') return 'From conversation';
  return '';
}

/**
 * The Q&A log as Export writes it, and as a deal's new log starts. The person in the app who wrote or accepted an answer
 * stays in the app: an accepted draft says when, not by whom. Who responded on the outside (Responded by)
 * is carried as usual.
 */
export function questionsSheet(rows: Question[]): (string | number)[][] {
  const header = [
    '#', 'Workstream', 'Priority', 'Submitted by', 'Question', 'Received', 'Status', 'Response', 'Responded by',
    'Date responded', 'Response origin',
  ];
  return [header,
    ...rows.map((q) => {
      const response = loggedResponse(q);
      return [q.n, q.workstream, q.priority, q.askedBy, q.text, q.received, STATUS_LABEL[q.status],
        response, q.respondedBy, q.responded, responseOrigin(q)];
    })];
}
/** A person's finding whose title the model wrote (an issues-list point) carries the AI mark on its title (#1063). */
const personOrigin = (f: Finding) => (f.aiTitle ? `${AI_LABEL} title` : 'Person');
export function findingsSheet(
  rows: Finding[], confirmed: (source: Source) => boolean = () => true,
): (string | number)[][] {
  // the finding's own words, without the citation markers (the Sources column lists what they point to)
  const detail = (f: Finding) => {
    return f.body.map(plainCited).join('\n\n');
  };
  const origin = (f: Finding) => (
    f.origin === 'ai' ? AI_LABEL : f.origin === 'chat' ? 'From conversation' : personOrigin(f)
  );
  // no Reviewed by: a person in the app is never named in a spreadsheet
  const sources = (f: Finding) => f.sources.filter(confirmed)
    .map((s) => s.doc + (s.loc ? ` · ${s.loc}` : '')).join('\n');
  const reviewedOn = (f: Finding) => (f.reviewed ? longDate(f.reviewed.at) : '');
  return [['Title', 'Detail', 'Workstream', 'Status', 'Raised', 'Origin', 'Reviewed on', 'Sources', 'Note'],
    ...rows.map((f) => [
      f.title, detail(f), f.workstream, f.status === 'open' ? 'Open' : 'Closed', longDate(f.raisedAt), origin(f),
      reviewedOn(f), sources(f), f.note,
    ])];
}
/** Maximum number of characters Excel accepts in one cell. */
export const EXCEL_CELL_MAX = 32767;
/**
 * Nothing that goes into a cell of the Q&A log or the findings export may be longer than one Excel cell holds, so an
 * export is always whole and comes back unchanged. One rule, checked by the store before anything is
 * saved (see `overLimit`). Typing stops there; the model is told the target, and text it writes that runs over is
 * sent back to be shortened, never cut.
 */
export const TEXT_MAX = EXCEL_CELL_MAX;
/** what the model is told to stay under (`limits.textShare` of one cell); text over it is sent back, never cut */
export const MODEL_TEXT_MAX = Math.floor((EXCEL_CELL_MAX * control.limits.textShare) / 100);
/** Whether one text, or paragraphs saved together in one cell with a blank line between, is longer than the target. */
export const overTarget = (text: string | readonly string[]): boolean =>
  (typeof text === 'string' ? text : text.join('\n\n')).length > MODEL_TEXT_MAX;
export const TOO_LONG = `Keep it to at most ${TEXT_MAX.toLocaleString('en-US')} characters, the most one Excel cell holds`;
/** Check the plain Excel cell for a response with attached evidence (#2062). */
function responseExceedsCell(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const response = CitedValue.safeParse(value);
  if (!response.success) throw chained('Cannot check the cell limit for invalid response pieces', response.error);
  return plainCited(response.data).length > TEXT_MAX;
}

/** the name of the first text in a question or finding that would not fit in its export cell, or null */
export function overLimit(kind: string, r: Record<string, unknown>): string | null {
  if (kind !== 'question' && kind !== 'finding') return null;
  for (const [key, value] of Object.entries(r)) {
    if (typeof value === 'string' && value.length > TEXT_MAX) return key;
  }
  if (kind === 'question' && responseExceedsCell(r.response)) return 'response';
  const hasFindingDetail = kind === 'finding' && Object.hasOwn(r, 'body');
  if (hasFindingDetail) {
    const detail = CitedBody.safeParse(r.body);
    if (!detail.success) throw chained('Cannot check the Excel cell limit for invalid finding detail', detail.error);
    if (detail.data.map(plainCited).join('\n\n').length > TEXT_MAX) return 'detail';
  }
  return null;
}
/** the note that ends an export cell cut to fit the file, so a cut is never silent (`fitCells`) */
const CUT_NOTE = ' … [cut: longer than Excel allows in one cell]';
/** Cut and mark oversized cells, retaining their zero-based table coordinates. */
export function fitCells(table: (string | number)[][]) {
  const cutCells: { row: number; column: number }[] = [];
  const fitted = table.map((cells, row) => cells.map((cell, column) => {
    if (typeof cell !== 'string' || cell.length <= EXCEL_CELL_MAX) return cell;
    cutCells.push({ row, column });
    return cell.slice(0, EXCEL_CELL_MAX - CUT_NOTE.length) + CUT_NOTE;
  }));
  return { table: fitted, cut: cutCells.length, cutCells };
}
