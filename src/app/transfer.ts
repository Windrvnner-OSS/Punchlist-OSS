/**
 * Import and export orchestration. Choosing rows and building tables is pure
 * (domain/importExport); reading and writing workbooks goes through the
 * SpreadsheetCodec port and handing the file over through the FileSystem port.
 * Exports change nothing. Imports change records only through ImportQuestions.
 */
import { plainCited } from '../domain/citedValue';
import { questionsToExport, type QuestionExportFilter } from './exportRows';
import type { Store } from './store';
import { recordFailure } from './failureLog';
import { settled } from './settled';
import type { SheetPreview } from '../ports';
import { describeCellChange } from '../domain/importedCells';
import { IMPORT_FIELDS } from '../domain/importExport';
import type { State } from './state';
import type { Question } from '../domain/model';
import {
  questionsSheet, bareDateColumns, fitCells, suggestMapping, sameText, sameWords,
  type Mapping, type ImportRow,
} from '../domain/importExport';
import { ImportQuestions, type ImportInput, type ImportPlan } from './commands/importQuestions';
import { lineOf, suggestMatches, type AcceptedMatch, type Suggestion } from '../domain/qaMatch';
import { importSourceName, openImportFile, type ImportSource } from './importFile';
import { findSheet, isSheetName, sameSheetName, type SheetReadOptions } from '../domain/sheets';
import { ok, fail, failureText, rejected, type Result } from '../domain/result';

type Destination = { to: string };
type SheetExport = { path: string; rows: number; ids: string[]; cutCells: { id: string; column: string }[] };

export async function saveSheet(
  store: Store, destination: Destination, sheetName: string, table: (string | number)[][], ids: string[],
): Promise<Result<SheetExport>> {
  if (!ids.length) return fail({ kind: 'rejected', message: 'Nothing to export' });
  const write = store.services.fs.writePath;
  if (!write) return fail({ kind: 'rejected', message: 'Export cannot be written here' });
  const fit = fitCells(table);
  const file = await settled(() => store.services.sheets.write(sheetName, fit.table));
  if (!file.ok) return file;
  const { ext, bytes } = file.value;
  const { to } = destination;
  if (!to.toLowerCase().endsWith(`.${ext}`)) {
    return fail({ kind: 'invalid', message: `Give the destination a .${ext} extension` });
  }
  const written = await settled(() => write(to, bytes));
  if (!written.ok) return written;
  const cutCells = fit.cutCells.map(({ row, column }) => ({ id: ids[row - 1], column: String(table[0][column]) }));
  return ok({ ...written.value, rows: ids.length, ids, cutCells });
}

export async function exportQuestions(store: Store, dealId: string, input: Destination & QuestionExportFilter) {
  const state = store.get();
  if (!state.deals[dealId]) return fail({ kind: 'notFound', message: 'Deal not found' });
  const rows = questionsToExport(state, dealId, input);
  return saveSheet(store, input, 'Q&A log', questionsSheet(rows), rows.map(({ id }) => id));
}

export interface ImportTable {
  name: string;
  columns: string[];
  /** Source positions, before the reader leaves out unused columns. Older kept imports may omit them. */
  cols?: number[];
  rows: string[][];
  lines: number[];
  mapping: Mapping;
  /** Kept so the file can be read again when the person picks another sheet or heading row. */
  bytes: Uint8Array;
  sheets: string[];
  sheet: string;
  headerRow: number;
  lastRow: number;
  previews: SheetPreview[];
  /** The layout shown came from the model. */
  proposedByAi?: boolean;
  /** A Date column the model could not place, with the service's own error; the import goes on without it. */
  unplaced?: string;
}

/** Check only explicit choices, preserving the reader's own failure and the source table unchanged. */
export function validateImportLocation(read: Result<ImportTable>, requested: SheetReadOptions): Result<ImportTable> {
  if (!read.ok) return read;
  const { sheet, headerRow } = requested;
  const otherSheet = sheet !== undefined && !sameSheetName(sheet, read.value.sheet);
  if (otherSheet || (headerRow !== undefined && headerRow !== read.value.headerRow)) {
    return fail(rejected('The selected worksheet or heading row is not in the file'));
  }
  return read;
}

/** Read (or re-read) a file's bytes with the person's choice of sheet and heading row. */
export async function readImportBytes(
  store: Store, name: string, bytes: Uint8Array, opts?: SheetReadOptions,
): Promise<Result<ImportTable>> {
  const table = await settled(() => store.services.sheets.read(bytes, name, opts));
  if (!table.ok) return table;
  if (!table.value.columns.length) return fail({ kind: 'invalid', message: 'The file has no rows' });
  const { columns, cols, rows, lines, sheets = [], sheet = '', headerRow = 1, previews = [] } = table.value;
  const lastRow = table.value.lastRow ?? rows.length + 1;
  return ok({
    name, columns, cols, rows, lines, mapping: suggestMapping(columns), bytes, sheets, sheet, headerRow, lastRow,
    previews,
  });
}

export const isImportTableFile = isSheetName;

/** Read a chosen file into a table of strings with a suggested column mapping. Nothing is changed. */
export async function readImportFile(
  store: Store,
  file: ImportSource,
  options?: SheetReadOptions,
): Promise<Result<ImportTable>> {
  if (!isImportTableFile(importSourceName(file))) {
    return fail({ kind: 'invalid', message: 'Choose a spreadsheet: .xlsx, .xlsm, .xls, .xlsb, .ods or .csv' });
  }
  const opened = await openImportFile(store, file, 'The file could not be opened');
  if (!opened.ok) return opened;
  const { name, bytes } = opened.value;
  const t = await readImportBytes(store, name, bytes, options);
  if (t.ok && !t.value.rows.length) return fail({ kind: 'invalid', message: 'The file has no rows' });
  return t;
}

// ---- import: what an import would change, worked out before anything is written ----

interface ImportChange {
  n: number;
  field: string;
  from: string;
  to: string;
  /** A change between values that match after whitespace is collapsed and trimmed. */
  spacing?: true;
}
interface ImportPreviewRow {
  line: number;
  outcome: 'updated' | 'unchanged' | 'restored' | 'new' | 'unmatched-with-suggestion' | 'waiting';
  n: number;
  changes: ImportChange[];
  suggestion?: Suggestion;
  match?: 'same-text-and-blank-sender';
  reason?: string;
  importedCells?: Question['importedCells'];
  importedColumns?: Question['importedColumns'];
}

export interface ImportPreview {
  rows: ImportPreviewRow[];
  created: number;
  updated: number;
  waiting: number;
  unreadStatus?: string[];
  /** deleted questions a row matches, brought back */
  restored: number;
  changes: ImportChange[];
  /** the changes to a question's retained log cells ("Other log cells"), apart from `changes` (#1779) */
  cellChanges?: ImportChange[];
  /** rows that matched nothing, and the question each could be: shown, never applied unless accepted */
  suggestions: Suggestion[];
}
const PREVIEW_FIELDS: [keyof Question, string][] = [
  ['text', 'Question'], ['askedBy', 'Submitted by'], ['received', 'Received'], ['workstream', 'Workstream'],
  ['priority', 'Priority'], ['status', 'Status'], ['response', 'Response'], ['respondedBy', 'Responded by'],
  ['responded', 'Date responded'],
];

/**
 * Runs the import's own plan without committing it, and reports what it would do: how many questions it adds,
 * and for each existing question it touches, which fields change from what to what. Because this is the same
 * plan the import runs, the preview cannot disagree with the result.
 */
export function previewImport(
  store: Store, dealId: string, rows: ImportRow[], answerResponded = false,
  accepted: AcceptedMatch[] = [],
): Result<ImportPreview> {
  const input = { dealId, rows, answerResponded, accepted };
  const state = store.get();
  const plan = ImportQuestions.plan(state, input, store.planContext('preview'));
  return plan.ok ? ok(importPreviewOf(state, input, plan.value as ImportPlan)) : plan;
}

export function importPreviewOf(state: State, input: ImportInput, plan: ImportPlan): ImportPreview {
  const rows = importOutcomeRows(input, plan);
  const count = (outcome: ImportPreviewRow['outcome']) => rows.filter((row) => row.outcome === outcome).length;
  const cellChanges = retainedCellChanges(state, plan);
  return {
    rows, created: count('new') + count('unmatched-with-suggestion'), updated: count('updated'),
    restored: count('restored'), waiting: count('waiting'), changes: importFieldChanges(rows),
    ...(plan.unreadStatus.length ? { unreadStatus: plan.unreadStatus } : {}),
    ...(cellChanges.length ? { cellChanges } : {}),
    suggestions: rows.flatMap(({ suggestion }) => suggestion ? [suggestion] : []),
  };
}

const OTHER_LOG_CELLS = 'Other log cells';

function retainedCellChange(was: Question, next: Question): ImportChange[] {
  const cells = describeCellChange(was, next);
  return cells ? [{ n: next.n, field: OTHER_LOG_CELLS, ...cells }] : [];
}

/**
 * The "Other log cells" change of each existing or restored question the import writes, in question order (#1779).
 * A restored question is compared with its deleted snapshot, as its field changes are.
 */
function retainedCellChanges(state: State, plan: ImportPlan): ImportChange[] {
  const changes = plan.upserts.flatMap(({ kind, record }) => {
    if (kind !== 'question') return [];
    const was = state.questions[record.id] ?? (state.tombstones[record.id]?.snapshot as Question | undefined);
    return was ? retainedCellChange(was, record as Question) : [];
  });
  return changes.sort((first, second) => first.n - second.n);
}

/** The import preview includes fields to be edited or restored with a question. */
export function importFieldChanges(rows: ImportPreviewRow[], includeRestored = false) {
  const changes = rows.filter(({ outcome }) => outcome === 'updated' || (includeRestored && outcome === 'restored'))
    .flatMap((row) => row.changes.filter(({ field }) => field !== OTHER_LOG_CELLS));
  return changes.sort((first, second) => first.n - second.n);
}

export function importOutcomeRows(
  input: Pick<ImportInput, 'rows'>, plan: ImportPlan,
): ImportPreviewRow[] {
  const suggestions = suggestMatches(input.rows, plan.live, plan.matches, plan.rowDigest);
  return plan.rowSteps.map((step, index) =>
    importOutcomeRow(input.rows[index], lineOf(input.rows[index], index), step, suggestions.get(index)));
}

function importOutcomeRow(
  row: ImportRow, line: number, { before, after, restored, reason }: ImportPlan['rowSteps'][number],
  suggestion: Suggestion | undefined,
): ImportPreviewRow {
  const { n, importedCells, importedColumns } = after;
  const was = before ?? (reason ? after : undefined);
  const match = was && !restored && !was.askedBy.trim() && !row.askedBy.trim() && sameText(was.text, row.text)
    ? 'same-text-and-blank-sender' as const : undefined;
  const details = { line, n, match, importedCells, importedColumns };
  if (reason) return { ...details, outcome: 'waiting', changes: [], reason };
  if (!before) {
    return { ...details, outcome: suggestion ? 'unmatched-with-suggestion' : 'new', changes: [], suggestion };
  }
  if (before === after) return { ...details, outcome: 'unchanged', changes: [] };
  return {
    ...details, outcome: restored ? 'restored' : 'updated',
    changes: [...importChanges(before, after), ...retainedCellChange(before, after)],
  };
}

function importChanges(was: Question, next: Question): ImportChange[] {
  return PREVIEW_FIELDS.flatMap(([key, field]) => {
    const from = key === 'response' ? plainCited(was.response) : String(was[key] ?? '');
    const to = key === 'response' ? plainCited(next.response) : String(next[key] ?? '');
    return from === to ? [] : [{ n: next.n, field, from, to, ...(sameWords(from, to) ? { spacing: true } : {}) }];
  });
}

/** the date fields a bare "Date" heading can stand for (`bareDateColumns`) */
const DATE_FIELDS = ['received', 'responded'] as const;

/**
 * Settle the columns headed only "Date" from the sheet's contents: the model is shown the sheet and says which of the
 * date fields each is. Its answer is a proposal checked against the file: a field is taken only when the heading it
 * names is a bare "Date" column of this table and the field has no column yet. The sheet and heading row stay as read.
 */
async function settleDateColumns(store: Store, table: ImportTable): Promise<Result<ImportTable>> {
  const layout = store.services.ai.layout;
  if (!layout) return fail({ kind: 'rejected', message: 'The backend does not offer this' });
  const shown = table.previews.filter((preview) => sameSheetName(preview.name, table.sheet));
  const r = await layout({ fileName: table.name, bytes: table.bytes, sheets: shown, fields: [...DATE_FIELDS] });
  if (!r.ok) return r;
  // an answer about another table of the sheet says nothing about this one
  if (!sameSheetName(r.value.sheet, table.sheet) || r.value.headerRow !== table.headerRow) return ok(table);
  const bare = bareDateColumns(table.columns);
  const mapping = { ...table.mapping };
  const [receivedSaid, respondedSaid] = DATE_FIELDS.map((field) => r.value.fields?.[field]);
  // one heading named for both fields cannot say which; none is placed
  if (receivedSaid !== undefined && receivedSaid === respondedSaid) return ok(table);
  for (const field of DATE_FIELDS) {
    const said = r.value.fields?.[field];
    const named = (index: number) => typeof said === 'string' && table.columns[index].trim() === said.trim();
    const column = bare.find(named);
    // one column, one field: a column already placed, by a rule or for the other date field, is not placed again
    const taken = Object.values(mapping).includes(column ?? null);
    if (column !== undefined && mapping[field] === null && !taken) mapping[field] = column;
  }
  const placed = DATE_FIELDS.some((field) => mapping[field] !== table.mapping[field]);
  return ok({ ...table, mapping, ...(placed ? { proposedByAi: true } : {}) });
}

/**
 * Whether the model has a date to settle: one column headed only "Date" and a date field with no column yet. With
 * two such columns the heading cannot say which is meant, so none is placed and `mapping` names it.
 */
const needsDateSettled = (table: ImportTable) =>
  bareDateColumns(table.columns).length === 1 && DATE_FIELDS.some((field) => table.mapping[field] === null);

/**
 * What the model settles when the person chose nothing: where the table is, when no question column is recognised, and
 * which date a column headed only "Date" holds. Without a question column, a failure fails with the service's own
 * error. A Date column the model cannot place is left unplaced, its error kept in the failure log and in `unplaced`,
 * so a model that is down does not stop a file that otherwise reads. The Q&A import and keeping a file as the
 * deal's log both read a file this way.
 */
export async function settleLayout(store: Store, table: ImportTable): Promise<Result<ImportTable>> {
  if (!store.get().can.layout) return ok(table);
  let read = table;
  if (read.mapping.text === null) {
    const proposal = await settled(() => proposeLayout(store, read));
    if (!proposal.ok) return proposal;
    read = proposal.value;
  }
  if (!needsDateSettled(read)) return ok(read);
  const dates = await settled(() => settleDateColumns(store, read));
  if (dates.ok) return dates;
  const cause = `Column "Date" was not placed: ${failureText(dates.error)}`;
  recordFailure(store.services.failures, { at: store.services.clock.now(), what: 'date column', id: read.name, cause });
  return ok({ ...read, unplaced: cause });
}

/** The one column whose heading is exactly the text the model named; none when two columns carry it (#2358). */
function columnNamed(columns: string[], said: string): number | undefined {
  const named = columns.flatMap((heading, index) => heading.trim() === said.trim() ? [index] : []);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * Ask the model where the table is. Its answer is treated as a proposal and checked against the file: the sheet must exist,
 * the row must be in range, and a field is taken only when the heading it names is really in that row. Anything else is
 * dropped. Returns the table re-read at the proposed place with the proposed columns, or the reason there is no proposal.
 */
export async function proposeLayout(store: Store, table: ImportTable): Promise<Result<ImportTable>> {
  const layout = store.services.ai.layout;
  if (!layout) return fail({ kind: 'rejected', message: 'The backend does not offer this' });
  const r = await layout({ fileName: table.name, bytes: table.bytes, sheets: table.previews, fields: IMPORT_FIELDS.map(([k]) => k) });
  if (!r.ok) return r;
  const { sheet: proposed, headerRow } = r.value;
  const sheet = findSheet(table.sheets, proposed, (name) => name);
  if (sheet === undefined || !Number.isInteger(headerRow)) {
    return fail({ kind: 'invalid', message: 'The proposal did not fit the file' });
  }
  const again = await readImportBytes(store, table.name, table.bytes, { sheet, headerRow, preserveWhitespace: true });
  if (!again.ok) return again;
  const mapping = { ...again.value.mapping };
  for (const [k] of IMPORT_FIELDS) {
    const said = r.value.fields?.[k]; if (typeof said !== 'string' || !said.trim()) continue;
    const i = columnNamed(again.value.columns, said);
    if (i === undefined) continue;
    // one column, one field
    for (const [o] of IMPORT_FIELDS) if (o !== k && mapping[o] === i) mapping[o] = null;
    mapping[k] = i;
  }
  if (mapping.text == null) return fail({ kind: 'invalid', message: 'No question column was proposed' });
  return ok({ ...again.value, mapping, proposedByAi: true });
}
