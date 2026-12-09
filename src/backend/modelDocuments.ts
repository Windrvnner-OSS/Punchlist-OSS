/** Document preparation shared by the model connectors. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SERVICE } from '../control';
import { commentLine } from './commentLines';
import type { Converter } from './convert';
import { COMMENT_WORKBOOK, sheetComments } from './sheetComments';
import { expected } from '../domain/errors';
import { makeStagingFolder } from './temporaryFile.mjs';

type DocumentFile = { name: string; bytes: Uint8Array };

/** Workbook names that storable reads as a grid. CSV is already text. */
export const isStorableWorkbook = (name: string): boolean => /\.(xlsx|xlsm|xlsb|xls|ods)$/i.test(name);

/** A spreadsheet grid, with one line per row and cells split by tabs, followed by cell comments. */
async function sheetText(convert: Converter, file: DocumentFile): Promise<string> {
  if (!convert.sheets) throw new Error(`${file.name} is a spreadsheet, and this converter cannot read one`);
  const dir = makeStagingFolder(os.tmpdir());
  try {
    const at = path.join(dir, path.basename(file.name));
    fs.writeFileSync(at, file.bytes);
    const sheets = await convert.sheets(at, true);
    const grid = sheets.map((sheet) =>
      `Sheet "${sheet.name}"\n${sheet.grid.map((row) => row.join('\t')).join('\n')}`).join('\n\n');
    const comments = COMMENT_WORKBOOK.test(file.name) ? sheetComments(file.bytes) : [];
    if (!comments.length) return grid;
    const lines = comments.map((comment) => commentLine(`${comment.sheet}!${comment.cell}`, comment));
    return `${grid}\n\nComments\n${lines.join('\n')}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Send the original PDF or text, and convert a spreadsheet to text. */
export async function storable(file: DocumentFile, convert?: Converter): Promise<{ bytes: Uint8Array; type: string }> {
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
    throw new Error(`${SERVICE} cannot read ${file.name}: only PDFs, text and spreadsheets`, { cause: error });
  }
  return { bytes, type: 'text/plain' };
}
