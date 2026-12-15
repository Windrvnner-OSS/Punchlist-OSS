/**
 * A deal's Q&A log as a file: the team's own file on their NAS or drive, which people edit with or
 * without the app. The app reads the current log, applies its edits and reads the result back to check that
 * nothing else changed. It archives the old version before saving the updated log (qaLogFolder).
 */
import { busyLogSave, type EditClaim, type EditLocks, type LockIdentity } from './qaLogEditLock';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Converter } from './convert';
import type { QaLogFiles, SpreadsheetCodec } from '../ports';
import type { Mapping } from '../domain/importExport';
import { ok, fail, failedAs, failedWith, invalid, type Result } from '../domain/result';
import {
  CSV_SHEET, findSheet, isCsvName, isWritableLogName, parseCsvPaced, savesAsWorkbook, withSteps, writtenAsMeant,
  writableLogFormats,
  type Sheet, type SheetEdit, type SheetReadOptions,
} from '../domain/sheets';
import { directXlsx, editLog, libreOfficeSheets } from './spreadsheets';
import { decodeText } from '../domain/textEncoding';
import { firstExcelEscapedCharacter } from '../domain/cellText';
import { CSV_TEXT_SLICE, nextTurn } from './csvPacing';
import {
  saveLog, createLog, sha256, pendingRestore, keptEdits, settleKept, RETAINED_EDIT_AGE,
} from './qaLogFolder';
import { isRefusal, refusal } from './refusal';
import { keptLogColumns, logLayoutChanged, resolveLogMapping } from '../domain/qaLogLayout';
import { makeStagingFolder } from './temporaryFile.mjs';
import { folderOverlapProblem } from './cleanupPaths';
import { readLogSnapshot, withPublicationContext } from './qaLogReceipts';
import {
  atLinkedTable, mergeRetainedLogEdits, removeLogWorkFolder, type KeptReadChoice, type LogSheets,
} from './qaLogWork';

function retainedLogEdits(folder: string, file: string) {
  let wait: number | undefined;
  const found = keptEdits(folder, file, (delay) => {
    wait = Math.max(wait ?? 0, delay);
  });
  return { found, wait };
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

/** A refusal comes from the log itself (a CSV's invalid text, a workbook that says no); other failures may pass. */
function saveFailure(req: Parameters<QaLogFiles['save']>[0], error: unknown) {
  const kind = isRefusal(error) ? 'rejected' as const : 'failed' as const;
  return failedAs(kind, 'The log was not saved', withPublicationContext(req.folder, req.file, error));
}

async function prepareLogEdit(
  conv: Converter, base: string, req: Parameters<QaLogFiles['save']>[0],
) {
  try {
    return ok(await editLog(conv, base, req.sheet, req.steps));
  } catch (error) {
    return saveFailure(req, error);
  }
}

type LogFileOptions = {
  convert?: Converter; now?: () => Date; storageRoots?: readonly string[];
  /** #2451: A save holds the edit lock only while it writes (staging, move, archive, publish). */
  locks?: EditLocks;
};

/** #2108: Reading can restore a displaced copy, so all workbook operations use the same guard. */
function logStorageProblem(o: LogFileOptions, folder: string, file: string) {
  const roots = o.storageRoots ?? [];
  const at = path.join(folder, file);
  const overlap = folderOverlapProblem('Q&A log file', at, roots);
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
  claim?: EditClaim,
) {
  const overlap = logStorageProblem(o, req.folder, req.file);
  if (overlap) return overlap;
  const at = o.now?.() ?? new Date();
  const identity = o.locks?.identity;
  const saved = saveLog({ folder: req.folder, file: req.file, bytes, was: req.stamp, at, baseBytes, claim, identity });
  return ok(saved.status === 'written' ? { ...saved, stamp: sha256(bytes) } : saved);
}

function logSheets(convert: Converter | undefined): LogSheets {
  return async (file, preserveLineBreaks = false) => {
    if (/\.csv$/i.test(file)) return csvLogSheets(file, preserveLineBreaks);
    if (!convert?.sheets) throw new Error('no spreadsheet reader');
    return convert.sheets(file, false, false, preserveLineBreaks);
  };
}

/** Direct Excel edits check their written cells and untouched parts in editLog (#1152). */
async function checkConvertedLog(
  sheets: LogSheets, base: string, out: string, baseBytes: Uint8Array, bytes: Uint8Array,
  sheet: string, steps: SheetEdit[],
): Promise<string | null> {
  if (directXlsx(path.extname(base), baseBytes)) return null;
  fs.writeFileSync(out, bytes);
  return writtenAsMeant(await sheets(base, true), await sheets(out, true), sheet, steps);
}

/** #2108: Check the destination before restoring a displaced workbook. */
async function logPlace(o: LogFileOptions, folder: string, file: string) {
  const overlap = logStorageProblem(o, folder, file);
  if (overlap) return overlap;
  if (!isWritableLogName(file)) {
    return fail(invalid(`Only ${writableLogFormats.join(', ')} logs can be updated`));
  }
  const at = path.join(folder, file);
  try {
    await restoreHoldingLock(o, folder, file);
  } catch (error) {
    return failedWith('The Q&A log could not be restored', error);
  }
  return fs.existsSync(at)
    ? ok(at)
    : fail({ kind: 'notFound' as const, message: `The Q&A log isn’t at ${at} any more` });
}

/**
 * #2451: A restore writes the live workbook, so it holds the edit lock while it writes, as LibreOffice locks before
 * it writes. Finding the restore writes nothing and takes no lock. A busy lock skips the restore: the log then reads
 * as missing, and its recovery intent stays for a later look.
 */
async function restoreHoldingLock(o: LogFileOptions, folder: string, file: string): Promise<void> {
  const restore = pendingRestore(folder, file);
  if (restore) await withEditLock(o, { folder, file }, () => restore(o.locks?.identity));
}

type LogSource = Parameters<QaLogFiles['read']>[0];

function workbookBytes(at: LogSource, file: string): Uint8Array {
  return readLogSnapshot(at.folder, at.file, () => fs.readFileSync(file));
}

async function stampLog(o: LogFileOptions, at: LogSource) {
  const file = await logPlace(o, at.folder, at.file);
  if (!file.ok) return file;
  try {
    return ok(sha256(workbookBytes(at, file.value)));
  } catch (error) {
    return failedWith('The log could not be read', withPublicationContext(at.folder, at.file, error));
  }
}

async function includeRetainedEdits(
  conv: Converter, sheets: LogSheets, at: LogSource, bytes: Uint8Array, choice: KeptReadChoice,
  optsKept: ReadOptions['kept'], read: ReturnType<typeof fileSnapshot>,
) {
  const mapping = read.mapping;
  const kept = optsKept && mapping ? keptLogColumns(mapping) : optsKept;
  if (!kept) return ok(read);
  const { found, wait } = retainedLogEdits(at.folder, at.file);
  const young = wait === undefined ? {} : { retainedEditWaiting: true as const };
  if (!found.length) return ok({ ...read, retainedRetryAfter: wait, ...young });
  const retainedRetryAfter = wait ?? RETAINED_EDIT_AGE;
  const merged = await mergeRetainedLogEdits(conv, sheets, at, bytes, found, choice, kept, read);
  // An edit the merge left for the next update (a transient read failure) is as unreadable now as a young one.
  const unread = found.some((edit) => !merged.kept.files.some((done) => done.name === edit.name));
  const waiting = wait === undefined && !unread ? {} : { retainedEditWaiting: true as const };
  const after = mappingAfterKept(mapping, read.cols, merged.cols);
  return after.ok ? ok({ ...read, ...merged, mapping: after.value, retainedRetryAfter, ...waiting }) : after;
}

async function readQaLog(o: LogFileOptions, conv: Converter, sheets: LogSheets, at: LogSource, opts: ReadOptions) {
  const file = await logPlace(o, at.folder, at.file);
  if (!file.ok) return file;
  let bytes: Uint8Array;
  try {
    bytes = workbookBytes(at, file.value);
  } catch (error) {
    return failedWith('The Q&A log could not be read', withPublicationContext(at.folder, at.file, error));
  }
  const { sheet, headerRow, layout } = opts;
  const choice = { sheet, headerRow, preserveWhitespace: !!layout };
  const codec = libreOfficeSheets(conv, (error) => withPublicationContext(at.folder, at.file, error));
  const result = await readLogTable(codec, bytes, at.file, choice);
  if (!result.ok) return result;
  const table = result.value;
  const resolved = mappingForRead(table, opts);
  if (!resolved.ok) return resolved;
  const read = fileSnapshot(table, bytes, resolved.value);
  if (opts.kept && table.sheet === undefined) return fail(logLayoutChanged());
  const keptChoice = opts.kept && table.sheet !== undefined ? { ...choice, sheet: table.sheet } : choice;
  return includeRetainedEdits(conv, sheets, at, bytes, keptChoice, opts.kept, read);
}

/**
 * LibreOffice reads a CR in a cell (stored as `_x000D_`, as Office requires) back as a line feed, so its read-back
 * cannot tell CR LF from LF. A cell holding such a character was already checked against the file's own text when it
 * was written (`restoreExportText`), so it is taken as written here.
 */
function withVerifiedEscapes(read: Sheet[], written: Sheet[]): Sheet[] {
  return read.map((sheet, index) => ({
    ...sheet,
    grid: sheet.grid.map((row, rowIndex) => row.map((cell, column) => {
      const wanted = written[index]?.grid[rowIndex]?.[column] ?? '';
      return firstExcelEscapedCharacter(wanted) ? wanted : cell;
    })),
  }));
}

type LogSaveRequest = Parameters<QaLogFiles['save']>[0];
type WorkbookSave = { req: LogSaveRequest; base: string; work: string };

function publishAsWorkbook(o: LogFileOptions, req: LogSaveRequest, bytes: Uint8Array) {
  // The source may have been saved during conversion. Read it again on the next attempt.
  const live = sha256(fs.readFileSync(path.join(req.folder, req.file)));
  if (live !== req.stamp) return ok({ status: 'later' as const, reason: 'conflict' as const });
  const stem = req.file.slice(0, req.file.length - path.extname(req.file).length);
  const made = createLogFile(o, { folder: req.folder, file: `${stem}.xlsx`, bytes });
  return made.ok ? ok({ status: 'written' as const, archive: req.file, ...made.value }) : made;
}

type PublishWorkbook = (bytes: Uint8Array) => ReturnType<typeof withEditLock<ReturnType<typeof publishAsWorkbook>>>;

async function verifyAndPublishWorkbook(
  publish: PublishWorkbook, sheets: LogSheets, { req, work }: WorkbookSave,
  before: Sheet[], readBackOf: (read: Sheet[]) => Sheet[], sheet: string, bytes: Uint8Array,
) {
  const out = path.join(work, 'out.xlsx');
  fs.writeFileSync(out, bytes);
  const readBack = readBackOf(await sheets(out, true));
  const wrong = writtenAsMeant(before, readBack, sheet, req.steps);
  if (wrong) {
    return fail({ kind: 'rejected' as const, message: `The log was not saved: in the new version ${wrong}` });
  }
  return publish(bytes);
}

function missingLogSheet(sheet: string) {
  return fail({ kind: 'rejected' as const, message: `The log was not saved: there is no sheet named ${sheet}` });
}

/**
 * A CSV log is never written to. The update is made in memory on the CSV's cells and saved as a new workbook beside
 * it, named like the CSV with .xlsx (the first free name). The CSV stays as it is and is returned as the archive copy
 * of the version replaced. The workbook is read back and must hold the CSV's cells with the update made, nothing else.
 */
async function saveCsvAsWorkbook(
  o: LogFileOptions, conv: Converter, sheets: LogSheets, save: WorkbookSave,
) {
  const { req, base } = save;
  const open = openLogWait(req, o.locks?.identity);
  if (open) return open;
  const before = await sheets(base, true);
  const edited = withSteps(before, req.sheet, req.steps);
  if (!edited) return missingLogSheet(req.sheet);
  const sheet = findSheet(edited, req.sheet, ({ name }) => name)!;
  const written = await libreOfficeSheets(conv).write(sheet.name, sheet.grid);
  if (!written.ok) return written;
  const asWritten = (read: Sheet[]) => withVerifiedEscapes(read, edited);
  // #2451: The lock is held for the open check, the stamp check and the new workbook only.
  const publish: PublishWorkbook = (made) =>
    withEditLock(o, req, (claim) => openLogWait(req, o.locks?.identity, claim) ?? publishAsWorkbook(o, req, made));
  return verifyAndPublishWorkbook(publish, sheets, save, before, asWritten, sheet.name, written.value.bytes);
}

function resolveLogSheet(before: Sheet[] | undefined, sheet: string): string {
  return (before && findSheet(before, sheet, ({ name }) => name)?.name) || sheet;
}

/**
 * A CSV, .xls or .xlsb open in Excel or LibreOffice may still be saved by its owner, so the deal does not move off it
 * yet: the update waits, whether the file was opened before the conversion or while it ran. The lock identity tells
 * our own lock files, a crash leftover included, from another program's; inside the edit lock the claim is passed
 * too (#2451).
 */
function openLogWait(req: LogSaveRequest, identity?: LockIdentity, claim?: EditClaim) {
  const busy = busyLogSave(req.folder, req.file, identity, claim);
  return busy ? ok(busy) : null;
}

/** Save legacy workbooks beside the original and use the direct Excel editor to protect formula cells. */
async function saveLegacyAsWorkbook(
  o: LogFileOptions, conv: Converter, sheets: LogSheets, save: WorkbookSave,
) {
  const { req, base, work } = save;
  const open = openLogWait(req, o.locks?.identity);
  if (open) return open;
  if (!conv.previewWorkbook) throw new Error('The converter cannot re-export the log as an Excel workbook');
  const before = await sheets(base, true);
  const sheet = resolveLogSheet(before, req.sheet);
  const edited = withSteps(before, sheet, req.steps);
  if (!edited) return missingLogSheet(req.sheet);
  const converted = path.join(work, 'converted.xlsx');
  const workbook = await conv.previewWorkbook(base);
  if (!directXlsx('.xlsx', workbook)) throw new Error('The converted log is not an Excel workbook');
  fs.writeFileSync(converted, workbook);
  const bytes = await editLog(conv, converted, sheet, req.steps);
  // The converted cells are compared as they read, with no escaped text taken as written: nothing was checked.
  // #2451: The lock is held for the open check, the stamp check and the new workbook only.
  const publish: PublishWorkbook = (made) =>
    withEditLock(o, req, (claim) => openLogWait(req, o.locks?.identity, claim) ?? publishAsWorkbook(o, req, made));
  return verifyAndPublishWorkbook(publish, sheets, save, before, (read) => read, sheet, bytes);
}

/**
 * #2451: Hold the edit lock only for the write that follows the preparation, and give it back whatever the outcome.
 * A busy log stops the write with nothing changed; `write` receives the claim to hand to the checks inside it.
 */
async function withEditLock<T>(
  o: LogFileOptions, req: { folder: string; file: string }, write: (claim?: EditClaim) => Promise<T> | T,
) {
  const held = o.locks?.acquire(req.folder, req.file);
  if (held?.status === 'busy') {
    const by = held.by ? { by: held.by } : {};
    return ok({ status: 'later' as const, reason: 'busy' as const, ...by });
  }
  try {
    return await write(held?.claim);
  } finally {
    if (held) o.locks?.release(held.claim);
  }
}

async function saveQaLog(
  o: LogFileOptions, conv: Converter, sheets: LogSheets, req: Parameters<QaLogFiles['save']>[0],
) {
  const file = await logPlace(o, req.folder, req.file);
  if (!file.ok) return file;
  return saveHeldQaLog(o, conv, sheets, { req, at: file.value });
}

async function saveHeldQaLog(
  o: LogFileOptions, conv: Converter, sheets: LogSheets,
  { req, at }: { req: Parameters<QaLogFiles['save']>[0]; at: string },
) {
  const work = makeStagingFolder(os.tmpdir());
  try {
    const ext = path.extname(req.file);
    const base = path.join(work, `base${ext}`);
    const baseBytes = readLogSnapshot(req.folder, req.file, () => {
      fs.copyFileSync(at, base);
      return fs.readFileSync(base);
    });
    if (sha256(baseBytes) !== req.stamp) return ok({ status: 'later' as const, reason: 'conflict' as const });

    if (savesAsWorkbook(ext)) {
      const save = { req, base, work };
      if (isCsvName(ext)) return await saveCsvAsWorkbook(o, conv, sheets, save);
      return await saveLegacyAsWorkbook(o, conv, sheets, save);
    }
    const direct = directXlsx(ext, baseBytes);
    const before = !direct && conv.sheets ? await sheets(base, true) : undefined;
    const sheet = resolveLogSheet(before, req.sheet);
    const edited = await prepareLogEdit(conv, base, { ...req, sheet });
    if (!edited.ok) return edited;
    const bytes = edited.value;
    const out = path.join(work, `out${ext}`);
    const wrong = await checkConvertedLog(sheets, base, out, baseBytes, bytes, sheet, req.steps);
    if (wrong) return fail({ kind: 'rejected', message: `The log was not saved: in the new version ${wrong}` });

    return await withEditLock(o, req, (claim) => publishLogEdit(o, req, bytes, baseBytes, claim));
  } catch (error) {
    return saveFailure(req, error);
  } finally {
    // A scratch folder held by another program is left in place and does not fail a save.
    removeLogWorkFolder(work);
  }
}

export function nodeQaLogs(o: LogFileOptions): QaLogFiles {
  // A CSV log does not need a converter.
  const conv: Converter = o.convert ?? Object.assign(
    () => Promise.reject(new Error('no converter')), { id: 'none' },
  );
  const sheets = logSheets(o.convert);
  return {
    stamp: (at) => stampLog(o, at),
    read: (at, opts) => readQaLog(o, conv, sheets, at, opts),
    settle: async (req) => settleLogFiles(o, req),
    save: (req) => saveQaLog(o, conv, sheets, req),
    create: async (req) => createLogFile(o, req),
  };
}
