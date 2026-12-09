/**
 * Import and export orchestration. Choosing rows and building tables is pure
 * (domain/importExport); reading and writing workbooks goes through the
 * SpreadsheetCodec port and handing the file over through the FileSystem port.
 * Exports change nothing. Imports change records only through ImportQuestions.
 */
import { responseWithCitations } from '../domain/cite';
import { findingsToExport, questionsToExport, type FindingRowsFilter, type QuestionExportFilter } from './exportRows';
import type { Store } from './store';
import { recordFailure } from './failureLog';
import { outputCitationPresence } from './outputCitationPresence';
import { sourceKey } from '../backend/presentSources';
import { settled } from './settled';
import type { SheetPreview } from '../ports';
import { describeCellChange } from '../domain/importedCells';
import { IMPORT_FIELDS } from '../domain/importExport';
import { type State, dealQuestions } from './state';
import type { Question } from '../domain/model';
import {
  questionsSheet, findingsSheet, bareDateColumns, fitCells, suggestMapping, sameText, sameWords,
  type Mapping, type ImportRow,
} from '../domain/importExport';
import { ImportQuestions, type ImportInput, type ImportPlan } from './commands/importQuestions';
import { lineOf, suggestMatches, type AcceptedMatch, type Suggestion } from '../domain/qaMatch';
import { importSourceName, openImportFile, type ImportSource } from './importFile';
import { ok, fail, type Result } from '../domain/result';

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

export async function exportFindings(store: Store, dealId: string, input: Destination & FindingRowsFilter) {
  const state = store.get();
  if (!state.deals[dealId]) return fail({ kind: 'notFound', message: 'Deal not found' });
  const rows = findingsToExport(state, dealId, input);
  const gone = await outputCitationPresence(store, dealId, rows.flatMap(({ sources }) => sources));
  const table = findingsSheet(rows, (source) => !gone.has(sourceKey(source.dealId ?? dealId, source.docId)));
  return saveSheet(store, input, 'Findings', table, rows.map(({ id }) => id));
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

type ImportLocation = { sheet?: string; headerRow?: number };

/** Read (or re-read) a file's bytes with the person's choice of sheet and heading row. */
export async function readImportBytes(
  store: Store, name: string, bytes: Uint8Array, opts?: ImportLocation,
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

export const isImportTableFile = (name: string) => /\.(xlsx|xlsm|xls|xlsb|ods|csv)$/i.test(name);

/** Read a chosen file into a table of strings with a suggested column mapping. Nothing is changed. */
export async function readImportFile(
  store: Store,
  file: ImportSource,
  options?: ImportLocation,
): Promise<Result<ImportTable>> {
  if (!isImportTableFile(importSourceName(file))) {
    return fail({ kind: 'invalid', message: 'Choose a spreadsheet: .xlsx, .xls, .ods or .csv' });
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
  const live = new Map(dealQuestions(state, input.dealId).map((question) => [question.id, question]));
  const suggestions = rowSuggestions(input.rows, [...live.values()], plan.matches);
  const writes = new Map(plan.upserts.filter((write) => write.kind === 'question')
    .map(({ record }) => [record.id, record as Question]));
  const rows = input.rows.map((row, index): ImportPreviewRow => {
    const line = lineOf(row, index);
    const id = plan.rowIds.get(index)!;
    const was = live.get(id);
    if (was && plan.waiting.has(index)) return { line, n: was.n, outcome: 'waiting', changes: [] };
    return previewRow(state, row, line, was, writes.get(id), suggestions.get(index));
  });
  const count = (outcome: ImportPreviewRow['outcome']) => rows.filter((row) => row.outcome === outcome).length;
  const cellChanges = retainedCellChanges(state, live, writes);
  return {
    rows, created: count('new') + count('unmatched-with-suggestion'), updated: count('updated'),
    restored: count('restored'), waiting: plan.waiting.size, changes: importFieldChanges(rows),
    ...(plan.unreadStatus.length ? { unreadStatus: plan.unreadStatus } : {}),
    ...(cellChanges.length ? { cellChanges } : {}), suggestions: [...suggestions.values()],
  };
}

/**
 * The "Other log cells" change of each existing or restored question the import writes, in question order (#1779).
 * A restored question is compared with its deleted snapshot, as its field changes are.
 */
function retainedCellChanges(state: State, live: Map<string, Question>, writes: Map<string, Question>): ImportChange[] {
  const changes: ImportChange[] = [];
  for (const [id, next] of writes) {
    const was = live.get(id) ?? (state.tombstones[id]?.snapshot as Question | undefined);
    const cells = was && describeCellChange(was, next);
    if (cells) changes.push({ n: next.n, field: 'Other log cells', ...cells });
  }
  return changes.sort((first, second) => first.n - second.n);
}

/** #1771: The file's display lines can repeat in supplied rows, so keep the matcher results by row index. */
function rowSuggestions(rows: ImportRow[], live: Question[], matched: ReadonlyMap<number, string>) {
  const indexed = rows.map((row, index) => ({ ...row, line: index + 2 }));
  return new Map(suggestMatches(indexed, live, matched).map((suggestion) => {
    const index = suggestion.line - 2;
    return [index, { ...suggestion, line: lineOf(rows[index], index) }];
  }));
}

/** The import preview includes fields to be edited or restored with a question. */
export function importFieldChanges(rows: ImportPreviewRow[], includeRestored = false) {
  const changes = rows.filter(({ outcome }) => outcome === 'updated' || (includeRestored && outcome === 'restored'))
    .flatMap((row) => row.changes);
  return changes.sort((first, second) => first.n - second.n);
}

function previewRow(
  state: State, row: ImportRow, line: number, was: Question | undefined, next: Question | undefined,
  suggestion: Suggestion | undefined,
): ImportPreviewRow {
  const n = (next ?? was)!.n;
  const match = was && !was.askedBy.trim() && !row.askedBy.trim() && sameText(was.text, row.text)
    ? 'same-text-and-blank-sender' : undefined;
  if (!next) return { line, outcome: 'unchanged', n, changes: [], match };
  if (was) return { line, outcome: 'updated', n, changes: importChanges(was, next), match };
  const deleted = state.tombstones[next.id];
  if (deleted) {
    return { line, outcome: 'restored', n, changes: importChanges(deleted.snapshot as Question, next) };
  }
  return { line, outcome: suggestion ? 'unmatched-with-suggestion' : 'new', n, changes: [], suggestion };
}

function importChanges(was: Question, next: Question): ImportChange[] {
  return PREVIEW_FIELDS.flatMap(([key, field]) => {
    const from = key === 'response' ? responseWithCitations(was) : String(was[key] ?? '');
    const to = key === 'response' ? responseWithCitations(next) : String(next[key] ?? '');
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
export async function settleDateColumns(store: Store, table: ImportTable): Promise<Result<ImportTable>> {
  const layout = store.services.ai.layout;
  if (!layout) return fail({ kind: 'rejected', message: 'The backend does not offer this' });
  const shown = table.previews.filter((preview) => preview.name === table.sheet);
  const r = await layout({ fileName: table.name, bytes: table.bytes, sheets: shown, fields: [...DATE_FIELDS] });
  if (!r.ok) return r;
  // an answer about another table of the sheet says nothing about this one
  if (r.value.sheet !== table.sheet || r.value.headerRow !== table.headerRow) return ok(table);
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
  const cause = `Column "Date" was not placed: ${dates.error.message}`;
  recordFailure(store.services.failures, { at: store.services.clock.now(), what: 'date column', id: read.name, cause });
  return ok({ ...read, unplaced: cause });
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
  if (!table.sheets.includes(r.value.sheet) || !Number.isInteger(r.value.headerRow)) return fail({ kind: 'invalid', message: 'The proposal did not fit the file' });
  const again = await readImportBytes(store, table.name, table.bytes, { sheet: r.value.sheet, headerRow: r.value.headerRow });
  if (!again.ok) return again;
  const norm = (x: string) => x.trim().toLowerCase(); const mapping = { ...again.value.mapping };
  for (const [k] of IMPORT_FIELDS) {
    const said = r.value.fields?.[k]; if (typeof said !== 'string' || !said.trim()) continue;
    const i = again.value.columns.findIndex((c) => norm(c) === norm(said));
    if (i >= 0) { for (const [o] of IMPORT_FIELDS) if (o !== k && mapping[o] === i) mapping[o] = null; mapping[k] = i; }   // one column, one field
  }
  if (mapping.text == null) return fail({ kind: 'invalid', message: 'No question column was proposed' });
  return ok({ ...again.value, mapping, proposedByAi: true });
}
