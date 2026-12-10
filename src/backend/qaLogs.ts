/**
 * A deal's Q&A log as a file: the team's own file on their NAS or drive, which people edit with or
 * without the app; the app keeps no copy of its own. An update reads the log as it is now, writes the app's steps into it,
 * reads the result back to check that nothing else changed, and saves it over the log, the version it replaces first going
 * to the folder's archive (qaLogFolder).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Converter } from './convert';
import type { QaLogFiles, SpreadsheetCodec } from '../ports';
import type { Mapping } from '../domain/importExport';
import { ok, fail, failedWith, invalid, type Result } from '../domain/result';
import {
  CSV_SHEET, parseCsvPaced, writtenAsMeant, withSteps, tableFrom, type Sheet, type SheetEdit, type SheetReadOptions,
} from '../domain/sheets';
import { directXlsx, editLog, libreOfficeSheets } from './spreadsheets';
import { decodeText } from '../domain/textEncoding';
import { CSV_TEXT_SLICE, nextTurn } from './csvPacing';
import {
  saveLog, createLog, sha256, restoreAside, keptEdits, settleKept, RETAINED_EDIT_AGE, type KeptEdit,
} from './qaLogFolder';
import { fixedCells } from './xlsxEdit';
import { isRefusal, refusal } from './refusal';
import { mergeKept, type KeptAsk, type KeptTable } from '../domain/keptMerge';
import { keptLogColumns, logLayoutChanged, resolveLogMapping } from '../domain/qaLogLayout';
import { noted } from '../ports/errorNotes';
import { makeStagingFolder } from './temporaryFile.mjs';
import { folderOverlapProblem } from './cleanupPaths';
import { readLogSnapshot } from './qaLogReceipts';

function retainedLogEdits(folder: string, file: string) {
  let wait: number | undefined;
  const found = keptEdits(folder, file, (delay) => {
    wait = Math.max(wait ?? 0, delay);
  });
  return { found, wait };
}

const EXT = /^\.(xlsx|xlsm|xls|ods|csv)$/i;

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

type ReadOptions = Parameters<QaLogFiles['read']>[1];
type SheetTable = Extract<Awaited<ReturnType<SpreadsheetCodec['read']>>, { ok: true }>['value'];

/** A missing linked tab needs the same remapping as any other change to the saved layout (#1889). */
async function readLogTable(
  codec: SpreadsheetCodec, bytes: Uint8Array, name: string, choice: SheetReadOptions,
): Promise<Result<SheetTable>> {
  const result = await codec.read(bytes, name, choice);
  if (!result.ok && choice.preserveWhitespace && result.error.kind === 'notFound') return fail(logLayoutChanged());
  return result;
}

function atLinkedTable(table: SheetTable, { sheet, headerRow }: ReadOptions) {
  return table.sheet === sheet && table.headerRow === headerRow;
}

function mappingForRead(table: SheetTable, opts: ReadOptions): Result<Mapping | undefined> {
  if (!opts.layout) return ok(undefined);
  if (!atLinkedTable(table, opts)) return fail(logLayoutChanged());
  return resolveLogMapping(opts.layout, table);
}

/** After a retained edit, use the mapping resolved on the original file even if compact indexes shift (#282). */
function mappingAfterKept(
  mapping: Mapping | undefined, before: number[], after: number[],
): Result<Mapping | undefined> {
  if (!mapping) return ok(undefined);
  const mapped = { ...mapping };
  for (const field of Object.keys(mapped) as (keyof Mapping)[]) {
    const index = mapping[field];
    if (index == null) continue;
    const column = after.indexOf(before[index]);
    if (column < 0) return fail(logLayoutChanged());
    mapped[field] = column;
  }
  return ok(mapped);
}

function fileSnapshot(table: SheetTable, bytes: Uint8Array, mapping: Mapping | undefined) {
  const { columns, rows } = table;
  return {
    columns, rows, mapping, cols: table.cols ?? columns.map((_, index) => index),
    lines: table.lines ?? rows.map((_, index) => index + 2), lastRow: table.lastRow ?? rows.length + 1,
    stamp: sha256(bytes),
  };
}

/** Formula cells are neither overwritten nor taken for edits. A CSV contains values only. */
function workbookFormulas(converter: Converter, extension: string, sheet: string) {
  if (/\.csv$/i.test(extension)) return undefined;
  const grid = (sheets: Sheet[]) => sheets.find(({ name }) => name === sheet)?.grid ?? [];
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

/** a CSV file's text; invalid text is the file's own refusal, a file that can't be opened is not */
async function csvText(file: string): Promise<string> {
  const bytes = await fs.promises.readFile(file);
  try {
    return decodeText(bytes);
  } catch (error) {
    throw refusal(error as Error);
  }
}

/** Read a CSV log as its single sheet, yielding between parser slices (#444). */
async function csvLogSheets(file: string, preserveLineBreaks: boolean): Promise<Sheet[]> {
  const text = await csvText(file);
  const grid = await parseCsvPaced(text, CSV_TEXT_SLICE, nextTurn, undefined, { preserveLineBreaks });
  return [{ name: CSV_SHEET, grid }];
}

function removeLogWorkFolder(work: string): void {
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (error) {
    noted(error, 'removing the work folder');
  }
}

/** A refusal comes from the log itself. Other edit failures may be transient. */
async function prepareLogEdit(conv: Converter, base: string, sheet: string, steps: SheetEdit[]) {
  try {
    return ok(await editLog(conv, base, sheet, steps));
  } catch (error) {
    const kind = isRefusal(error) ? 'rejected' as const : 'failed' as const;
    return fail({ kind, message: `The log was not saved: ${(error as Error).message}` });
  }
}

type LogFileOptions = { convert?: Converter; now?: () => Date; storageRoots?: readonly string[] };

/** #2108: Reading can restore a displaced copy, so all workbook operations use the same guard. */
function logStorageProblem(o: LogFileOptions, folder: string, file: string) {
  const roots = o.storageRoots ?? [];
  const at = path.join(folder, file);
  const overlap = folderOverlapProblem('Q&A log folder', folder, roots)
    ?? folderOverlapProblem('Q&A log file', at, roots);
  return overlap ? fail(invalid(overlap)) : null;
}

function settleLogFiles(o: LogFileOptions, req: Parameters<NonNullable<QaLogFiles['settle']>>[0]) {
  const overlap = logStorageProblem(o, req.folder, req.file);
  if (overlap) return overlap;
  try {
    return ok({ gone: settleKept(req.folder, req.file, req.kept) });
  } catch (error) {
    return failedWith('The kept edits were not filed', error);
  }
}

function createLogFile(o: LogFileOptions, req: Parameters<NonNullable<QaLogFiles['create']>>[0]) {
  const overlap = logStorageProblem(o, req.folder, req.file);
  if (overlap) return overlap;
  if (!fs.existsSync(req.folder)) {
    return fail({ kind: 'notFound', message: `The folder can’t be reached: ${req.folder}` });
  }
  try {
    const file = createLog(req.folder, req.file, req.bytes);
    return ok({ file, stamp: sha256(req.bytes) });
  } catch (e) {
    return fail({ kind: 'failed', message: `The log could not be made: ${(e as Error).message}` });
  }
}

/** Save only while the destination remains outside app storage after conversion. */
function publishLogEdit(
  o: LogFileOptions, req: Parameters<QaLogFiles['save']>[0], bytes: Uint8Array, baseBytes: Uint8Array,
) {
  const overlap = logStorageProblem(o, req.folder, req.file);
  if (overlap) return overlap;
  const at = o.now?.() ?? new Date();
  const saved = saveLog({ folder: req.folder, file: req.file, bytes, was: req.stamp, at, baseBytes });
  return ok(saved.status === 'written' ? { ...saved, stamp: sha256(bytes) } : saved);
}

export function nodeQaLogs(o: LogFileOptions): QaLogFiles {
  // A CSV log does not need a converter.
  const conv: Converter = o.convert ?? Object.assign(
    () => Promise.reject(new Error('no converter')), { id: 'none' },
  );
  /** every sheet of a file, as text */
  const sheets = async (file: string, preserveLineBreaks = false): Promise<Sheet[]> => {
    if (/\.csv$/i.test(file)) return csvLogSheets(file, preserveLineBreaks);
    if (!o.convert?.sheets) throw new Error('no spreadsheet reader');
    return o.convert.sheets(file, false, false, preserveLineBreaks);
  };
  /** Direct Excel edits check their written cells and untouched parts in editLog (#1152). */
  const checkConvertedLog = async (
    base: string, out: string, baseBytes: Uint8Array, bytes: Uint8Array, sheet: string, steps: SheetEdit[],
  ): Promise<string | null> => {
    if (directXlsx(path.extname(base), baseBytes)) return null;
    fs.writeFileSync(out, bytes);
    return writtenAsMeant(await sheets(base, true), await sheets(out, true), sheet, steps);
  };
  /** the log's place, or why it can't be used */
  const where = (folder: string, file: string) => {
    const overlap = logStorageProblem(o, folder, file);
    if (overlap) return overlap;
    if (!EXT.test(path.extname(file))) return fail({ kind: 'invalid' as const, message: 'Only .xlsx, .xlsm, .xls, .ods and .csv logs can be updated' });
    const at = path.join(folder, file); restoreAside(folder, file); return fs.existsSync(at) ? ok(at) : fail({ kind: 'notFound' as const, message: `The Q&A log isn’t at ${at} any more` });
  };
  /**
   * The log (`file`, its `bytes`, as read: `read`) with edits kept aside brought in, each merged against the archive copy
   * it was made from (keptMerge). `kept.files` are the ones to file in the archive once the update is saved: those merged,
   * and those that can never be (no archive copy they were made from, or another sheet or heading row). One that could not
   * be read (damaged, say) is filed as it is. `cols`: the question and number columns, by their places in the table's columns.
   * Each file says what of it the log does not get: `left` when some of their changes are not brought in (none merged, or
   * cells with nowhere to go), and `clashes`, its rows where the log's value stays; and `steps` when some are in `kept.steps`. A `.kept` file was merged at an earlier
   * update and is only filed now, so it says nothing.
   */
  const bringIn = async (
    file: string, bytes: Uint8Array, folder: string, found: KeptEdit[],
    opts: SheetReadOptions & { sheet: string; headerRow: number }, cols: { text: number; n?: number; by?: number },
    read: KeptTable,
  ) => {
    const ext = path.extname(file); const steps: SheetEdit[] = []; const clashes = new Set<number>(); let table = read; const files = found.filter((k) => !k.base);
    const ask: (KeptAsk & { file: string })[] = [];                                     // rows the person says where they go
    const done = new Map<KeptEdit, KeptOutcome>();
    if (files.length === found.length) {
      return { ...read, kept: { files: keptFileResults(files, done), steps, clashes: [], ask } };
    }
    const work = makeStagingFolder(os.tmpdir());
    try {
      /** a copy under the log's extension, for the readers (a kept edit's own name ends in .old) */
      const copy = (from: string, name: string, hash?: string) =>
        copyLogFile(from, path.join(work, `${name}${ext}`), hash);
      const formulas = workbookFormulas(conv, ext, opts.sheet);
      const { snapshot, fixed } = await readKeptLog(work, ext, bytes, opts.sheet, sheets, formulas);
      let now = snapshot;
      for (const [i, k] of found.entries()) {
        if (!k.base) continue;
        try {
          const bf = copyArchivedBase(k.base, path.join(work, `base${i}${ext}`));
          const kf = copy(path.join(folder, k.name), `kept${i}`, k.hash);
          const ks = await sheets(kf);
          const bs = await sheets(bf); const base = tableFrom(bs, opts), kept = tableFrom(ks, opts);
          files.push(k);
          if (!base || !kept || !atLinkedTable(base, opts) || !atLinkedTable(kept, opts)) continue;
          const ours = await formulas?.(bf, bs);
          const theirs = await formulas?.(kf, ks);
          const { text, n, by } = currentKeptColumns(cols, read, table);
          const m = mergeKept(base, kept, table, text, fixed, theirs, n, ours, by);
          ask.push(...m.ask.map((a) => ({ ...a, file: k.name })));
          if (!m.steps.length && !m.clashes.length) { done.set(k, { left: m.left > 0, clashes: [], ...(m.ask.length ? { steps: true as const } : {}) }); continue; }
          const next = withSteps(now, opts.sheet, m.steps); const t = next && tableFrom(next, opts); if (!next || !t) continue;
          steps.push(...m.steps); for (const c of m.clashes) clashes.add(c); now = next; table = t; done.set(k, { left: m.left > 0, clashes: m.clashes, ...(m.steps.length || m.ask.length ? { steps: true as const } : {}) });
        } catch (e) {
          // only a typed refusal (the file itself causes it: damaged, or its archive copy gone) is filed as it
          // is, or it would be tried at every update; any other failure (a timeout, a file held for a moment)
          // is left for the next
          if (isRefusal(e)) {
            if (files.at(-1) !== k) files.push(k);
          } else {
            noted(e, `filing the kept edit ${k.name}`);
            if (files.at(-1) === k) files.pop();
          }
        }
      }
    }
    catch (error) {
      noted(error, 'reading the kept edits');
      // the log itself could not be read so: next time
      return { ...read, kept: { files: [], steps: [], clashes: [], ask: [] } };
    }
    finally {
      removeLogWorkFolder(work);
    }
    const kept = { files: keptFileResults(files, done), steps, clashes: [...clashes].sort((a, b) => a - b), ask };
    const { columns, cols: positions, rows, lines, lastRow } = table;
    return { columns, cols: positions, rows, lines, lastRow, kept };
  };
  async function includeRetainedEdits(
    at: Parameters<QaLogFiles['read']>[0], file: string, bytes: Uint8Array,
    choice: SheetReadOptions & { sheet: string; headerRow: number },
    optsKept: ReadOptions['kept'], read: ReturnType<typeof fileSnapshot>,
  ) {
    const mapping = read.mapping;
    const kept = optsKept && mapping ? keptLogColumns(mapping) : optsKept;
    if (!kept) return ok(read);
    const { found, wait } = retainedLogEdits(at.folder, at.file);
    if (!found.length) return ok({ ...read, retainedRetryAfter: wait });
    const retainedRetryAfter = wait ?? RETAINED_EDIT_AGE;
    const merged = await bringIn(file, bytes, at.folder, found, choice, kept, read);
    const after = mappingAfterKept(mapping, read.cols, merged.cols);
    return after.ok ? ok({ ...read, ...merged, mapping: after.value, retainedRetryAfter }) : after;
  }
  return {
    async stamp(at) {
      const file = where(at.folder, at.file);
      if (!file.ok) return file;
      try {
        const { bytes } = readLogSnapshot(at.folder, at.file, () => fs.readFileSync(file.value));
        return ok(sha256(bytes));
      } catch (error) {
        return failedWith('The log could not be read', error);
      }
    },
    async read(at, opts) {
      const w = where(at.folder, at.file);
      if (!w.ok) return w;
      let bytes: Uint8Array;
      try {
        bytes = readLogSnapshot(at.folder, at.file, () => fs.readFileSync(w.value)).bytes;
      } catch (error) {
        return failedWith('The Q&A log could not be read', error);
      }
      const { sheet, headerRow, layout } = opts;
      const choice = { sheet, headerRow, preserveWhitespace: !!layout };
      const r = await readLogTable(libreOfficeSheets(conv), bytes, at.file, choice);
      if (!r.ok) return r;
      const t = r.value;
      const resolved = mappingForRead(t, opts);
      if (!resolved.ok) return resolved;
      const mapping = resolved.value;
      const read = fileSnapshot(t, bytes, mapping);
      return includeRetainedEdits(at, w.value, bytes, choice, opts.kept, read);
    },
    settle: async (req) => settleLogFiles(o, req),
    async save(req) {
      const logPlace = where(req.folder, req.file);
      if (!logPlace.ok) return logPlace;
      const work = makeStagingFolder(os.tmpdir());
      try {
        const ext = path.extname(req.file);
        const base = path.join(work, `base${ext}`);
        const { bytes: baseBytes } = readLogSnapshot(req.folder, req.file, () => {
          fs.copyFileSync(logPlace.value, base);
          return fs.readFileSync(base);
        });
        if (sha256(baseBytes) !== req.stamp) return ok({ status: 'later' as const });

        const edited = await prepareLogEdit(conv, base, req.sheet, req.steps);
        if (!edited.ok) return edited;
        const bytes = edited.value;
        const out = path.join(work, `out${ext}`);
        const wrong = await checkConvertedLog(base, out, baseBytes, bytes, req.sheet, req.steps);
        if (wrong) return fail({ kind: 'rejected', message: `The log was not saved: in the new version ${wrong}` });

        return publishLogEdit(o, req, bytes, baseBytes);
      } catch (error) {
        return failedWith('The log was not saved', error);
      } finally {
        // A scratch folder held by another program is left in place and does not fail a save.
        removeLogWorkFolder(work);
      }
    },
    create: async (req) => createLogFile(o, req),
  };
}
