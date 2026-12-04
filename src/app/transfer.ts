import { selectedWorkstream } from '../domain/order';
/**
 * Import and export orchestration. Choosing rows and building tables is pure
 * (domain/importExport); reading and writing workbooks goes through the
 * SpreadsheetCodec port and handing the file over through the FileSystem port.
 * Exports change nothing. Imports change records only through ImportQuestions.
 */
import { nameCanon, namesMatch } from '../domain/names';
import type { Store } from './store';
import { settled } from './settled';
import type { SheetPreview } from '../ports';
import { describeCellChange } from '../domain/importedCells';
import { IMPORT_FIELDS } from '../domain/importExport';
import {
  type State, dealQuestions, dealFindings, findingWorkstreams,
  workstreamHead, qaStatusOnly, qaWorkstream, qaWorkstreamChoices,
} from './state';
import type { Question, Finding } from '../domain/model';
import {
  questionsSheet, findingsSheet, safeFileName, fitCells, suggestMapping, sameText, sameWords,
  type Mapping, type ImportRow,
} from '../domain/importExport';
import { ImportQuestions, type ImportInput, type ImportPlan } from './commands/importQuestions';
import { lineOf, suggestMatches, type AcceptedMatch, type Suggestion } from '../domain/qaMatch';
import { importSourceName, openImportFile, type ImportSource } from './importFile';
import { ok, fail, notFound, type Result } from '../domain/result';

const MIME = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv' } as const;

export interface QaExportFilter { status: 'open' | 'answered' | 'closed' | 'all'; workstream: string; askedBy: string[] }

function qaRowShown(row: Question, filter: QaExportFilter): boolean {
  return (filter.status === 'all' || row.status === filter.status)
    && (!filter.workstream || namesMatch(qaWorkstream(row), filter.workstream));
}

/** The export's asked-by list after one firm is turned on (added at the end) or off (every copy removed) (#1406). */
export const toggledFirm = (askedBy: string[], firm: string, on: boolean) => {
  const others = askedBy.filter((name) => !namesMatch(name, firm));
  return on ? [...others, firm] : others;
};

function firmSelection(askedBy: string[], rows: Question[]) {
  const canon = nameCanon([...askedBy, ...rows.map((row) => row.askedBy)]);
  const selected = new Set(askedBy.map(canon));
  return (firm: string) => selected.has(canon(firm));
}

export function questionRowsFor(state: State, dealId: string, filter: QaExportFilter): Question[] {
  const rows = dealQuestions(state, dealId);
  const firmSelected = firmSelection(filter.askedBy, rows);
  return rows.filter((row) => qaRowShown(row, filter) && firmSelected(row.askedBy));
}

/** The export opens on the page's status and workstream with every submitting firm selected. */
export function qaFilterFromPage(state: State, dealId: string): QaExportFilter {
  const { status } = state.ui.qaFilter;
  const rows = dealQuestions(state, dealId);
  const workstream = selectedWorkstream(qaWorkstreamChoices(rows), state.ui.qaFilter.workstream);
  const names = rows.map((row) => row.askedBy);
  const askedBy = [...new Set(names.map(nameCanon(names)))].sort();
  return { status: qaStatusOnly(status), workstream, askedBy };
}

/** Firm counts describe the available rows, and the footer counts the selected firms only. */
export function qaExportView(state: State, dealId: string, filter: QaExportFilter) {
  const rows = dealQuestions(state, dealId);
  const firmSelected = firmSelection(filter.askedBy, rows);
  const canon = nameCanon(rows.map((row) => row.askedBy));
  const firmCounts = new Map<string, number>();
  let firmsTotal = 0;
  let total = 0;
  for (const row of rows) {
    const shown = Number(qaRowShown(row, filter));
    const firm = canon(row.askedBy);
    firmCounts.set(firm, (firmCounts.get(firm) ?? 0) + shown);
    firmsTotal += shown;
    if (firmSelected(row.askedBy)) total += shown;
  }
  const firms = [...firmCounts.keys()].sort();
  const orderedCounts = new Map(firms.map((firm) => [firm, firmCounts.get(firm)!]));
  const allFirms = firms.every(firmSelected);
  const workstreams = qaWorkstreamChoices(rows);
  const workstream = selectedWorkstream(workstreams, filter.workstream);
  const selectAllFirms = (on: boolean) => on ? firms : [];
  return {
    firms, allFirms, firmSelected, selectAllFirms, firmCounts: orderedCounts, firmsTotal, total,
    workstreams, workstream,
  };
}

/** The workstream is compared as the Findings list heads it (trimmed, "No workstream" for none), so an export opened from a filtered list holds what the list shows. */
export interface FindingExportFilter { status: 'open' | 'closed' | 'all'; workstream: string; reviewedOnly: boolean }
export const findingRowsFor = (s: State, dealId: string, f: FindingExportFilter): Finding[] =>
  dealFindings(s, dealId).filter((row) => (f.status === 'all' || row.status === f.status)
    && (!f.workstream || namesMatch(workstreamHead(row), f.workstream)) && (!f.reviewedOnly || !!row.reviewed));

/** Reassess opens on Open, since the export does not have a Reassess filter. */
export function findingFilterFromPage(state: State): FindingExportFilter {
  const page = state.ui.findingFilter;
  const status = page.status === 'reassess' ? 'open' : page.status;
  return { status, workstream: page.workstream, reviewedOnly: page.reviewed === 'yes' };
}

export function findingExportView(state: State, dealId: string, filter: FindingExportFilter) {
  const workstreams = findingWorkstreams(dealFindings(state, dealId));
  const workstream = selectedWorkstream(workstreams, filter.workstream);
  return { workstreams, workstream, total: findingRowsFor(state, dealId, filter).length };
}

/**
 * How an export ended: the file was written or the person canceled the save, with its rows, its file name and the
 * number of cells cut at Excel's cell limit (#1628).
 */
export type SheetExport = {
  status: 'saved' | 'canceled';
  path?: string;
  rows: number;
  fileName: string;
  cellsCut: number;
};

async function saveSheet(
  store: Store,
  fileName: string,
  sheetName: string,
  table: (string | number)[][],
  live?: () => boolean,
): Promise<Result<Omit<SheetExport, 'rows'>>> {
  if (live && !live()) return exportRetired();
  const fit = fitCells(table);
  const file = await settled(() => store.services.sheets.write(sheetName, fit.table));
  if (!file.ok) return file;
  const { ext } = file.value;
  const savedName = `${safeFileName(fileName)}.${ext}`;
  const saved = await settled(() => saveExport(store, savedName, file.value, live));
  if (!saved.ok) return saved;
  const status = saved.value === 'canceled' ? 'canceled' : 'saved';
  if (status === 'saved' && fit.cut) {
    const [cells, was] = fit.cut === 1 ? ['cell', 'was'] : ['cells', 'were'];
    const text = `${fit.cut} ${cells} ${was} longer than Excel allows and ${was} cut at 32,767 characters in the file. `
      + 'Nothing in the app changed.';
    store.toast(text, 'warn', undefined, true);
  }
  const path = typeof saved.value === 'object' ? { path: saved.value.path } : {};
  return ok({ status, fileName: savedName, cellsCut: fit.cut, ...path });
}

const exportRetired = () => fail(notFound('Catalog session is no longer available'));

async function saveExport(
  store: Store, name: string, { ext, bytes }: { ext: keyof typeof MIME; bytes: Uint8Array }, live?: () => boolean,
) {
  if (live && !live()) return exportRetired();
  const { fs } = store.services;
  if (!live || !fs.pickSave || !fs.writePicked) return fs.save(name, bytes, MIME[ext]);
  const picked = await fs.pickSave(name.slice(0, -(ext.length + 1)), [{ label: 'Spreadsheet', ext }]);
  if (!live()) return exportRetired();
  if (!picked.ok) return picked;
  return picked.value ? fs.writePicked(picked.value.id, bytes) : ok('canceled' as const);
}

/** The file name of a Q&A log includes the canonical firm when only one is selected. */
function qaFileName(dealName: string, rows: Question[], filter: QaExportFilter): string {
  const base = `${dealName} Q&A log`;
  const chosen = filter.askedBy[0];
  if (!chosen || !filter.askedBy.every((name) => namesMatch(name, chosen))) return base;
  const existing = rows.find((row) => namesMatch(row.askedBy, chosen));
  const canon = nameCanon(rows.map((row) => row.askedBy));
  const firm = existing ? canon(existing.askedBy) : '';
  return firm ? `${base} - ${firm}` : base;
}

/** Writes the filtered questions to a file; `canceled` when the person dismissed the save dialog. */
export async function exportQuestions(
  store: Store,
  dealId: string,
  filter: QaExportFilter,
  live?: () => boolean,
): Promise<Result<SheetExport>> {
  const state = store.get();
  const deal = state.deals[dealId];
  if (!deal) return fail({ kind: 'notFound', message: 'Deal not found' });
  const rows = questionRowsFor(state, dealId, filter);
  if (!rows.length) return fail({ kind: 'rejected', message: 'Nothing to export' });
  const fileName = qaFileName(deal.name, dealQuestions(state, dealId), filter);
  const saved = await saveSheet(store, fileName, 'Q&A log', questionsSheet(rows), live);
  return saved.ok ? ok({ ...saved.value, rows: rows.length }) : saved;
}

/** Writes the filtered findings to a file; `canceled` when the person dismissed the save dialog. */
export async function exportFindings(
  store: Store,
  dealId: string,
  filter: FindingExportFilter,
  live?: () => boolean,
): Promise<Result<SheetExport>> {
  const state = store.get();
  const deal = state.deals[dealId];
  if (!deal) return fail({ kind: 'notFound', message: 'Deal not found' });
  const rows = findingRowsFor(state, dealId, filter);
  if (!rows.length) return fail({ kind: 'rejected', message: 'Nothing to export' });
  const saved = await saveSheet(store, `${deal.name} findings`, 'Findings', findingsSheet(rows), live);
  return saved.ok ? ok({ ...saved.value, rows: rows.length }) : saved;
}

export interface ImportTable {
  name: string;
  columns: string[];
  /** Source positions, before the reader leaves out unused columns. Older kept imports may omit them. */
  cols?: number[];
  rows: string[][];
  lines?: number[];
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
}

export type ImportLocation = { sheet?: string; headerRow?: number };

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

/** Read a chosen file into a table of strings with a suggested column mapping. Nothing is changed. */
export async function readImportFile(
  store: Store,
  file: ImportSource,
  options?: ImportLocation,
): Promise<Result<ImportTable>> {
  if (!/\.(xlsx|xlsm|xls|xlsb|ods|csv)$/i.test(importSourceName(file))) {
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

export interface ImportChange {
  n: number;
  field: string;
  from: string;
  to: string;
  /** A change between values that match after whitespace is collapsed and trimmed. */
  spacing?: true;
}
export interface ImportPreviewRow {
  line: number;
  outcome: 'updated' | 'unchanged' | 'restored' | 'new' | 'unmatched-with-suggestion' | 'waiting-on-conflict';
  n: number;
  changes: ImportChange[];
  suggestion?: Suggestion;
  match?: 'same-text-and-blank-sender';
}

export interface ImportPreview {
  rows: ImportPreviewRow[];
  created: number;
  updated: number;
  /** deleted questions a row matches, brought back */
  restored: number;
  /** rows whose question has two versions: left as it is until a person chooses one (#1739) */
  waiting?: number;
  changes: ImportChange[];
  /** the changes to a question's retained log cells ("Other log cells"), apart from `changes` (#1779) */
  cellChanges?: ImportChange[];
  /** rows that matched nothing, and the question each could be: shown, never applied unless accepted */
  suggestions: Suggestion[];
}
const PREVIEW_FIELDS: [keyof Question, string][] = [['text', 'Question'], ['askedBy', 'Submitted by'], ['received', 'Received'], ['workstream', 'Workstream'], ['priority', 'Priority'], ['status', 'Status'], ['response', 'Response'], ['respondedBy', 'Responded by'], ['responded', 'Date']];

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
    if (plan.waiting.has(index)) return { line, outcome: 'waiting-on-conflict', n: was!.n, changes: [] };
    return previewRow(state, row, line, was, writes.get(id), suggestions.get(index));
  });
  const count = (outcome: ImportPreviewRow['outcome']) => rows.filter((row) => row.outcome === outcome).length;
  const cellChanges = retainedCellChanges(state, live, writes);
  return {
    rows, created: count('new') + count('unmatched-with-suggestion'), updated: count('updated'),
    restored: count('restored'), ...(plan.waiting.size ? { waiting: plan.waiting.size } : {}),
    changes: importFieldChanges(rows),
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

/** The window's overwrite list shows live edits. Hosted change pages include the fields restored with a question. */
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
    const from = String(was[key] ?? '');
    const to = String(next[key] ?? '');
    return from === to ? [] : [{ n: next.n, field, from, to, ...(sameWords(from, to) ? { spacing: true } : {}) }];
  });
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
