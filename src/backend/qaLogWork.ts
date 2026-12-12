import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QaLogFiles, SpreadsheetCodec } from '../ports';
import { noted } from '../ports/errorNotes';
import { mergeKept, type KeptAsk, type KeptTable } from '../domain/keptMerge';
import {
  findSheet, sameSheetName, tableFrom, withSteps, type Sheet, type SheetEdit, type SheetReadOptions,
} from '../domain/sheets';
import type { Converter } from './convert';
import { sha256, type KeptEdit } from './qaLogFolder';
import { isRefusal, refusal } from './refusal';
import { makeStagingFolder } from './temporaryFile.mjs';
import { fixedCells } from './xlsxEdit';

type LogSource = Parameters<QaLogFiles['read']>[0];
type ReadOptions = Parameters<QaLogFiles['read']>[1];
type SheetTable = Extract<Awaited<ReturnType<SpreadsheetCodec['read']>>, { ok: true }>['value'];

export type LogSheets = (file: string, preserveLineBreaks?: boolean) => Promise<Sheet[]>;

/** A shared archive or working file can change before its local copy is made (#278). */
function copyLogFile(source: string, target: string, hash?: string): string {
  fs.copyFileSync(source, target);
  if (hash && sha256(fs.readFileSync(target)) !== hash) {
    throw Object.assign(new Error('The copied Q&A log bytes changed'), { changed: true });
  }
  return target;
}

function copyArchivedBase(base: NonNullable<KeptEdit['base']>, target: string): string {
  try {
    return copyLogFile(base.file, target, base.hash);
  } catch (error) {
    // A vanished or changed base cannot be merged, but the kept edit can still be filed as it is (#278).
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw refusal(new Error('The Q&A log archive disappeared', { cause: error }));
    }
    if ((error as { changed?: boolean }).changed) throw refusal(error as Error);
    throw error;
  }
}

export function atLinkedTable(table: SheetTable, { sheet, headerRow }: ReadOptions) {
  return table.sheet !== undefined && sameSheetName(table.sheet, sheet) && table.headerRow === headerRow;
}

/** Formula cells are neither overwritten nor taken for edits. A CSV contains values only. */
function workbookFormulas(converter: Converter, extension: string, sheet: string) {
  if (/\.csv$/i.test(extension)) return undefined;
  const grid = (sheets: Sheet[]) => findSheet(sheets, sheet, ({ name }) => name)?.grid ?? [];
  return async (file: string, values: Sheet[]) => {
    if (!converter.sheets) throw new Error('no spreadsheet reader');
    const formulas = grid(await converter.sheets(file, false, true));
    const shown = grid(values);
    return (row: number, column: number): string | false => {
      const value = formulas[row]?.[column] ?? '';
      return value.startsWith('=') && value !== (shown[row]?.[column] ?? '') ? value : false;
    };
  };
}

/** Keep the retained-edit calculation on the exact bytes whose stamp guards the write (#282). */
async function readKeptLog(
  work: string, extension: string, bytes: Uint8Array, sheet: string, sheets: (file: string) => Promise<Sheet[]>,
  formulas: ReturnType<typeof workbookFormulas>,
) {
  const file = path.join(work, `log${extension}`);
  fs.writeFileSync(file, bytes);
  const snapshot = await sheets(file);
  const formula = await formulas?.(file, snapshot);
  const merged = /\.xlsx$|\.xlsm$/i.test(extension) ? fixedCells(bytes, sheet) : () => false;
  const fixed = (row: number, column: number) => merged(row, column) || !!formula?.(row, column);
  return { snapshot, fixed };
}

/** A kept edit can change the compact indexes by clearing an unnamed column. Follow its sheet position (#282). */
function currentKeptColumns(cols: { text: number; n?: number; by?: number }, read: KeptTable, current: KeptTable) {
  const index = (old: number) => current.cols.indexOf(read.cols[old]);
  return {
    text: index(cols.text), n: cols.n === undefined ? undefined : index(cols.n),
    by: cols.by === undefined ? undefined : index(cols.by),
  };
}

type KeptOutcome = { left: boolean; clashes: number[]; steps?: true };

/** A file without an outcome either could not be merged or was already merged and only needs filing. */
function keptFileResults(files: KeptEdit[], outcomes: Map<KeptEdit, KeptOutcome>) {
  return files.map((file) => {
    const result = outcomes.get(file);
    const left = result ? result.left : !/\.kept$/i.test(file.name);
    return {
      name: file.name, hash: file.hash, ...(left ? { left: true as const } : {}),
      ...(result?.clashes.length ? { clashes: result.clashes } : {}),
      ...(result?.steps ? { steps: true as const } : {}),
    };
  });
}

export function removeLogWorkFolder(work: string): void {
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (error) {
    noted(error, 'removing the work folder');
  }
}

export type KeptReadChoice = SheetReadOptions & { sheet: string; headerRow: number };
type KeptColumns = { text: number; n?: number; by?: number };

interface KeptMergeState {
  table: KeptTable;
  sheets: Sheet[];
  steps: SheetEdit[];
  clashes: Set<number>;
  files: KeptEdit[];
  ask: (KeptAsk & { file: string })[];
  done: Map<KeptEdit, KeptOutcome>;
}

function finishKeptMerge(state: KeptMergeState) {
  const { table, files, done, steps, clashes, ask } = state;
  const kept = { files: keptFileResults(files, done), steps, clashes: [...clashes].sort((a, b) => a - b), ask };
  const { columns, cols, rows, lines, lastRow } = table;
  return { columns, cols, rows, lines, lastRow, kept };
}

type KeptMergeInput = {
  read: KeptTable;
  cols: KeptColumns;
  opts: KeptReadChoice;
  sheets: LogSheets;
  fixed: Awaited<ReturnType<typeof readKeptLog>>['fixed'];
  formulas: ReturnType<typeof workbookFormulas>;
};

async function mergeKeptCopy(
  input: KeptMergeInput, state: KeptMergeState, edit: KeptEdit, baseFile: string, keptFile: string,
) {
  const { opts, sheets, formulas, fixed, read, cols } = input;
  const keptSheets = await sheets(keptFile);
  const baseSheets = await sheets(baseFile);
  const base = tableFrom(baseSheets, opts);
  const kept = tableFrom(keptSheets, opts);
  state.files.push(edit);
  if (!base || !kept || !atLinkedTable(base, opts) || !atLinkedTable(kept, opts)) return;

  const ours = await formulas?.(baseFile, baseSheets);
  const theirs = await formulas?.(keptFile, keptSheets);
  const { text, n, by } = currentKeptColumns(cols, read, state.table);
  const merged = mergeKept(base, kept, state.table, text, fixed, theirs, n, ours, by);
  state.ask.push(...merged.ask.map((ask) => ({ ...ask, file: edit.name })));
  const hasSteps = merged.steps.length > 0;
  const hasAsks = merged.ask.length > 0;
  if (!hasSteps && !merged.clashes.length) {
    state.done.set(edit, { left: merged.left > 0, clashes: [], ...(hasAsks ? { steps: true } : {}) });
    return;
  }
  const next = withSteps(state.sheets, opts.sheet, merged.steps);
  const table = next && tableFrom(next, opts);
  if (!next || !table) return;
  state.steps.push(...merged.steps);
  for (const clash of merged.clashes) state.clashes.add(clash);
  state.sheets = next;
  state.table = table;
  state.done.set(edit, {
    left: merged.left > 0, clashes: merged.clashes, ...(hasSteps || hasAsks ? { steps: true } : {}),
  });
}

/** #2108: Log failed reads and leave transient failures for the next read. */
function keptCopyRefused(error: unknown, edit: KeptEdit, files: KeptEdit[]) {
  noted(error, `reading the kept edit ${edit.name}`);
  if (isRefusal(error)) {
    if (files.at(-1) !== edit) files.push(edit);
    return;
  }
  if (files.at(-1) === edit) files.pop();
}

/**
 * Merge each kept edit against its archived base. Keep unmergeable and already merged copies in the filing list,
 * but leave transient failures for the next update. A missing base or different table cannot be merged.
 * Columns refer to the original table's compact indexes. A file's `left` means some changes did not get into
 * the log, `clashes` lists rows where the log's value stayed, and `steps` marks files contributing changes or asks.
 */
export async function mergeRetainedLogEdits(
  conv: Converter, sheets: LogSheets, at: LogSource, bytes: Uint8Array, found: KeptEdit[],
  opts: KeptReadChoice, cols: KeptColumns, read: KeptTable,
) {
  const state: KeptMergeState = {
    table: read, sheets: [], steps: [], clashes: new Set(), files: found.filter((edit) => !edit.base),
    ask: [], done: new Map(),
  };
  if (state.files.length === found.length) return finishKeptMerge(state);

  const work = makeStagingFolder(os.tmpdir());
  const ext = path.extname(at.file);
  try {
    const formulas = workbookFormulas(conv, ext, opts.sheet);
    const { snapshot, fixed } = await readKeptLog(work, ext, bytes, opts.sheet, sheets, formulas);
    state.sheets = snapshot;
    const input = { read, cols, opts, sheets, formulas, fixed };
    for (const [index, edit] of found.entries()) {
      if (!edit.base) continue;
      try {
        const baseFile = copyArchivedBase(edit.base, path.join(work, `base${index}${ext}`));
        // The working name ends in .old. Copy with the workbook extension the reader expects.
        const keptFile = copyLogFile(path.join(at.folder, edit.name), path.join(work, `kept${index}${ext}`), edit.hash);
        await mergeKeptCopy(input, state, edit, baseFile, keptFile);
      } catch (error) {
        keptCopyRefused(error, edit, state.files);
      }
    }
  } catch (error) {
    noted(error, 'reading the kept edits');
    // The log itself could not be read. Retry next time.
    return { ...read, kept: { files: [], steps: [], clashes: [], ask: [] } };
  } finally {
    removeLogWorkFolder(work);
  }
  return finishKeptMerge(state);
}
