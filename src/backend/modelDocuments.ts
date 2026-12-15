/** Document preparation shared by the model connectors. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { control, PROVIDER } from '../control';
import type { Converter } from './convert';
import { workbookComments } from './sheetComments';
import { isSheetName, isWorkbookName } from '../domain/sheets';
import { expected } from '../domain/errors';
import { makeStagingFolder } from './temporaryFile.mjs';
import { convertedOnce } from './convertedOnce';
import { pageWorkbook, type WorkbookPage } from './modelWorkbook';
import { failedWith, resultError, unavailable } from '../domain/result';
import { WORKBOOK_PART } from './ooxmlPackage';
import { sheetNames } from './xlsxParts';
import { partText, readZip } from './zipParts';
import { openWorkbookSheet } from './sheetRead';
import type { Sheet } from '../domain/sheets';
import type { SheetPreviewOptions } from '../ports/sheetRead';

type DocumentFile = { name: string; bytes: Uint8Array };

const NATIVE_WORKBOOK = /\.xls[xm]$/i;

/** Workbook names that storable reads as a grid. CSV is already text. */
export const isStorableWorkbook = isWorkbookName;

export const isModelSheet = isSheetName;

function sourceOrder(sheets: Sheet[], bytes: Uint8Array): Sheet[] {
  const zip = readZip(bytes);
  // The converter's export order is sufficient for workbooks without native tab metadata.
  if (partText(zip, WORKBOOK_PART) === null) return sheets;
  const exports = new Map(sheets.map((sheet) => [sheet.name, sheet]));
  const ordered = sheetNames(zip).flatMap((name) => {
    const sheet = exports.get(name);
    exports.delete(name);
    return sheet ? [sheet] : [];
  });
  return [...ordered, ...exports.values()];
}

export async function withStagedModelDocument<T>(file: DocumentFile, read: (at: string) => Promise<T>): Promise<T> {
  const dir = makeStagingFolder(os.tmpdir());
  try {
    const at = path.join(dir, path.basename(file.name));
    fs.writeFileSync(at, file.bytes);
    return await read(at);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function readWorkbook(convert: Converter, file: DocumentFile) {
  if (!convert.sheets) throw new Error(`${file.name} is a spreadsheet, and this converter cannot read one`);
  const readSheets = convert.sheets.bind(convert);
  return withStagedModelDocument(file, async (at) => {
    // Keep embedded line breaks as displayed.
    const sheets = await readSheets(at, true, false, true);
    if (NATIVE_WORKBOOK.test(at)) {
      const comments = await workbookComments(at, convert.previewWorkbook, file.bytes);
      return { sheets: sourceOrder(sheets, file.bytes), comments, native: file.bytes };
    }
    if (!convert.previewWorkbook) throw new Error('No workbook converter is available to read cell notes');
    const native = await convert.previewWorkbook(at);
    const comments = await workbookComments('preview.xlsx', undefined, native);
    return { sheets: sourceOrder(sheets, native), comments, native };
  });
}

export function directWorkbookReader(convert?: Converter) {
  const once = convertedOnce<Awaited<ReturnType<typeof readWorkbook>>>(control.limits.convertedWorkbooksKept);
  return async (file: DocumentFile, options?: SheetPreviewOptions) => {
    if (!convert?.sheets) return unavailable('Spreadsheet display conversion is unavailable.');
    try {
      const extension = path.extname(file.name).toLowerCase();
      const workbook = await once(file.bytes, extension, () => readWorkbook(convert, file));
      if (!options) return pageWorkbook(workbook, control.limits.workbookCells);
      const sheet = openWorkbookSheet(workbook.native, options);
      if (!sheet.ok) return sheet;
      return pageWorkbook(workbook, control.limits.workbookCells, { options, layout: sheet.value.layout });
    } catch (error) {
      return failedWith(`Could not read ${file.name}`, error);
    }
  };
}

export function workbookPageText({ text, remaining }: WorkbookPage): string {
  if (!remaining.length) return text;
  return [text, '', 'Rectangles not shown:', ...remaining.map((range) => JSON.stringify(range))].join('\n');
}

async function sheetText(convert: Converter, file: DocumentFile): Promise<string> {
  const workbook = await readWorkbook(convert, file);
  const page = pageWorkbook(workbook, control.limits.workbookCells);
  if (!page.ok) throw resultError(page.error);
  return workbookPageText(page.value);
}

/** The error code of a refusal for size (see `withinFileLimit`). */
const OVERSIZE = 'oversize';
export const isOversize = (e: unknown) => (e as { code?: string } | null)?.code === OVERSIZE;

/**
 * Decision (docs/decisions.md, limits.fileMB): what is about to be sent over the configured size is refused, judged
 * on the prepared bytes (a spreadsheet by its text). The code `oversize` tells the store keeper that this is not a
 * service rejection, so the document is never counted as a failed send or labelled unreadable.
 */
export function withinFileLimit<T extends { bytes: Uint8Array }>(name: string, prepared: T): T {
  const allowedBytes = control.limits.fileMB * 1024 * 1024;
  if (prepared.bytes.length <= allowedBytes) return prepared;
  const message = `${name} is ${prepared.bytes.length} bytes, which exceeds the maximum allowed ${allowedBytes} bytes`
    + ' (limits.fileMB); it was not sent';
  throw Object.assign(new Error(message), { code: OVERSIZE });
}

/** Send the original PDF or text, and convert a spreadsheet to text, within the configured size. */
export async function storable(
  file: DocumentFile, convert?: Converter,
): Promise<{ bytes: Uint8Array; type: string }> {
  return withinFileLimit(file.name, await prepared(file, convert));
}

async function prepared(
  file: DocumentFile, convert?: Converter,
): Promise<{ bytes: Uint8Array; type: string }> {
  // Identify a PDF from its bytes (%PDF), not the spelling of the name.
  const { bytes } = file;
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return { bytes, type: 'application/pdf' };
  }
  if (isStorableWorkbook(file.name)) {
    if (!convert) throw new Error(`${file.name} is a spreadsheet, and there is no converter to read it with`);
    return { bytes: new TextEncoder().encode(await sheetText(convert, file)), type: 'text/plain' };
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    expected(error, 'ERR_ENCODING_INVALID_ENCODED_DATA');
    throw new Error(`${PROVIDER} cannot read ${file.name}: only PDFs, text and spreadsheets`, { cause: error });
  }
  return { bytes, type: 'text/plain' };
}
