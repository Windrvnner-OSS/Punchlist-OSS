/**
 * A deal's Q&A log as a file: the team's own file on their NAS or drive, which people edit with or
 * without the app. The app reads the current log, applies its edits and reads the result back to check that
 * nothing else changed. It archives the old version before saving the updated log (qaLogFolder).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Converter } from './convert';
import type { QaLogFiles, SpreadsheetCodec } from '../ports';
import type { Mapping } from '../domain/importExport';
import { ok, fail, failedAs, failedWith, type Result } from '../domain/result';
import {
  CSV_SHEET, findSheet, parseCsvPaced, sameSheetName, writtenAsMeant, withSteps, tableFrom,
  type Sheet, type SheetEdit, type SheetReadOptions,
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
import { folderOverlapProblem } from './cleanupPaths';
import { makeStagingFolder } from './temporaryFile.mjs';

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
  return table.sheet !== undefined && sameSheetName(table.sheet, sheet) && table.headerRow === headerRow;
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

function finishFailedKeptRead(error: unknown, file: KeptEdit, files: KeptEdit[]): void {
  noted(error, `reading the kept edit ${file.name}`);
  if (isRefusal(error)) {
    if (files.at(-1) !== file) files.push(file);
  } else if (files.at(-1) === file) {
    files.pop();
  }
}

/** A refusal comes from the log itself. Other edit failures may be transient. */
async function prepareLogEdit(conv: Converter, base: string, sheet: string, steps: SheetEdit[]) {
  try {
    return ok(await editLog(conv, base, sheet, steps));
  } catch (error) {
    const kind = isRefusal(error) ? 'rejected' as const : 'failed' as const;
    return failedAs(kind, 'The log was not saved', error);
  }
}

type LogFileOptions = { convert?: Converter; now?: () => Date; storageRoots?: readonly string[] };

/** #2108: Check before accessing a workbook, since an ordinary read can restore a displaced copy. */
function logStorageProblem(o: LogFileOptions, folder: string, file: string) {
  const roots = o.storageRoots ?? [];
  const overlap = folderOverlapProblem('Q&A log file', path.join(folder, file), roots);
  return overlap ? fail({ kind: 'invalid', message: overlap }) : null;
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
    out: string, before: Sheet[], bytes: Uint8Array, sheet: string, steps: SheetEdit[],
  ): Promise<string | null> => {
    fs.writeFileSync(out, bytes);
    return writtenAsMeant(before, await sheets(out, true), sheet, steps);
  };
  /** the log's place, or why it can't be used */
  const where = (folder: string, file: string) => {
    const overlap = logStorageProblem(o, folder, file);
    if (overlap) return overlap;
    if (!EXT.test(path.extname(file))) {
      return fail({ kind: 'invalid' as const, message: 'Only .xlsx, .xlsm, .xls, .ods and .csv logs can be updated' });
    }
    const at = path.join(folder, file);
    restoreAside(folder, file);
    if (fs.existsSync(at)) return ok(at);
    return fail({ kind: 'notFound' as const, message: `The Q&A log isn’t at ${at} any more` });
  };
  /**
   * Merge kept edits into the log, each against its archived base. Once the update is saved, file the merged
   * edits and those that cannot merge (missing base, different sheet or headers, or a damaged file).
   * `cols` gives the question and number positions. `left` marks edits that could not be brought in, `clashes`
   * identifies rows where the log's value stays, and `steps` marks files contributing edits or rows to place.
   * An already merged `.kept` file is only filed now.
   */
  const bringIn = async (
    file: string, bytes: Uint8Array, folder: string, found: KeptEdit[],
    opts: SheetReadOptions & { sheet: string; headerRow: number }, cols: { text: number; n?: number; by?: number },
    read: KeptTable,
  ) => {
    const ext = path.extname(file);
    const steps: SheetEdit[] = [];
    const clashes = new Set<number>();
    let table = read;
    const files = found.filter((k) => !k.base);
    // Rows the person says where they go.
    const ask: (KeptAsk & { file: string })[] = [];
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
          const bs = await sheets(bf);
          const base = tableFrom(bs, opts);
          const kept = tableFrom(ks, opts);
          files.push(k);
          if (!base || !kept || !atLinkedTable(base, opts) || !atLinkedTable(kept, opts)) continue;
          const ours = await formulas?.(bf, bs);
          const theirs = await formulas?.(kf, ks);
          const { text, n, by } = currentKeptColumns(cols, read, table);
          const m = mergeKept(base, kept, table, text, fixed, theirs, n, ours, by);
          ask.push(...m.ask.map((a) => ({ ...a, file: k.name })));
          const outcome: KeptOutcome = {
            left: m.left > 0,
            clashes: m.clashes,
            ...(m.steps.length || m.ask.length ? { steps: true } : {}),
          };
          if (!m.steps.length && !m.clashes.length) {
            done.set(k, outcome);
            continue;
          }
          const next = withSteps(now, opts.sheet, m.steps);
          const nextTable = next && tableFrom(next, opts);
          if (!next || !nextTable) continue;
          steps.push(...m.steps);
          for (const clash of m.clashes) clashes.add(clash);
          now = next;
          table = nextTable;
          done.set(k, outcome);
        } catch (e) {
          // only a typed refusal (the file itself causes it: damaged, or its archive copy gone) is filed as it
          // is, or it would be tried at every update; any other failure (a timeout, a file held for a moment)
          // is left for the next
          finishFailedKeptRead(e, k, files);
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
  return {
    async stamp(at) {
      const file = where(at.folder, at.file);
      if (!file.ok) return file;
      try {
        return ok(sha256(fs.readFileSync(file.value)));
      } catch (error) {
        return fail({ kind: 'failed', message: `The log could not be read: ${(error as Error).message}` });
      }
    },
    async read(at, opts) {
      const w = where(at.folder, at.file);
      if (!w.ok) return w;
      const bytes = new Uint8Array(fs.readFileSync(w.value));
      const { sheet, headerRow, layout } = opts;
      const choice = { sheet, headerRow, preserveWhitespace: !!layout };
      const r = await readLogTable(libreOfficeSheets(conv), bytes, at.file, choice);
      if (!r.ok) return r;
      const t = r.value;
      const resolved = mappingForRead(t, opts);
      if (!resolved.ok) return resolved;
      const mapping = resolved.value;
      const read = fileSnapshot(t, bytes, mapping);
      const kept = opts.kept && mapping ? keptLogColumns(mapping) : opts.kept;
      if (!kept) return ok(read);
      if (t.sheet === undefined) return fail(logLayoutChanged());
      let retainedRetryAfter: number | undefined;
      const found = keptEdits(at.folder, at.file, (delay) => {
        retainedRetryAfter = Math.max(retainedRetryAfter ?? 0, delay);
      });
      if (!found.length) return ok({ ...read, retainedRetryAfter });
      retainedRetryAfter ??= RETAINED_EDIT_AGE;
      const merged = await bringIn(w.value, bytes, at.folder, found, { ...choice, sheet: t.sheet }, kept, read);
      const after = mappingAfterKept(mapping, read.cols, merged.cols);
      return after.ok ? ok({ ...read, ...merged, mapping: after.value, retainedRetryAfter }) : after;
    },
    settle: async (req) => settleLogFiles(o, req),
    async save(req) {
      const logPlace = where(req.folder, req.file);
      if (!logPlace.ok) return logPlace;
      const work = makeStagingFolder(os.tmpdir());
      try {
        const ext = path.extname(req.file);
        const base = path.join(work, `base${ext}`);
        fs.copyFileSync(logPlace.value, base);
        const baseBytes = fs.readFileSync(base);
        if (sha256(baseBytes) !== req.stamp) return ok({ status: 'later' as const });

        const direct = directXlsx(ext, baseBytes);
        const before = !direct && conv.sheets && !/\.csv$/i.test(ext) ? await sheets(base, true) : undefined;
        const selected = before && findSheet(before, req.sheet, ({ name }) => name);
        const sheet = selected?.name ?? req.sheet;
        const edited = await prepareLogEdit(conv, base, sheet, req.steps);
        if (!edited.ok) return edited;
        const bytes = edited.value;
        if (!direct) {
          const out = path.join(work, `out${ext}`);
          const wrong = await checkConvertedLog(out, before ?? await sheets(base, true), bytes, sheet, req.steps);
          if (wrong) return fail({ kind: 'rejected', message: `The log was not saved: in the new version ${wrong}` });
        }

        const overlap = logStorageProblem(o, req.folder, req.file);
        if (overlap) return overlap;
        const at = o.now?.() ?? new Date();
        const saved = saveLog({ folder: req.folder, file: req.file, bytes, was: req.stamp, at });
        return ok(saved.status === 'written' ? { ...saved, stamp: sha256(bytes) } : saved);
      } catch (error) {
        return fail({ kind: 'failed', message: `The log was not saved: ${(error as Error).message}` });
      } finally {
        // A scratch folder held by another program is left in place and does not fail a save.
        removeLogWorkFolder(work);
      }
    },
    async create(req) {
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
    },
  };
}
