/**
 * Spreadsheets through LibreOffice, shipped in the app: any spreadsheet in (.xlsx, .xlsm, .xls, .xlsb, .ods, .csv),
 * .xlsx out, and the deal memo out as Word and PDF. The app has no spreadsheet library of its own.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { control } from '../control';
import { firstExcelEscapedCharacter } from '../domain/cellText';
import { codePointLabel } from '../domain/xmlCharacters';
import { type Converter } from './convert';
import { convertedOnce } from './convertedOnce';
import { pdfLines } from './pdfText';
import type { SpreadsheetCodec } from '../ports';
import { errorText, failedAs, failedWith, ok, fail, invalid } from '../domain/result';
import {
  cellsAsShown, encodeLike, exportDocument, exportSheetName, isWorkbook, readCsv, readSheetTable,
} from '../domain/sheets';
import type { Sheet, SheetEdit } from '../domain/sheets';
import { editCsv } from '../domain/csvEdit';
import { decodeText } from '../domain/textEncoding';
import { editXlsx } from './xlsxEdit';
import { refusal } from './refusal';
import { makeStagingFolder } from './temporaryFile.mjs';

async function convertWorkbook(convert: Converter, bytes: Uint8Array, ext: string): Promise<Sheet[]> {
  const dir = makeStagingFolder(os.tmpdir());
  try {
    const file = path.join(dir, `import${ext}`);
    fs.writeFileSync(file, bytes);
    // cells as the file shows them; a real date cell stays YYYY-MM-DD, which is how the import reads a date
    return cellsAsShown(await convert.sheets!(file), await convert.sheets!(file, true));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const unreadable = 'That file could not be read as a spreadsheet';
export function libreOfficeSheets(convert: Converter, readError?: (error: unknown) => unknown): SpreadsheetCodec {
  const converted = convertedOnce<Sheet[]>(control.limits.convertedWorkbooksKept);
  const workbookSheets = (bytes: Uint8Array, name: string) => {
    const ext = path.extname(name).toLowerCase() || '.xlsx';
    return converted(bytes, ext, () => convertWorkbook(convert, bytes, ext));
  };
  return {
    async read(bytes, name, opts) {
      if (/\.csv$/i.test(name)) return readCsv(bytes, opts);
      if (!isWorkbook(bytes) || !convert.sheets) {
        return fail(invalid(errorText(readError?.(unreadable) ?? unreadable)));
      }
      try {
        return readSheetTable(await workbookSheets(bytes, name), opts);
      } catch (error) {
        return failedAs('invalid', unreadable, readError ? readError(error) : error);
      }
    },
    async write(sheetName, rows) {
      if (!convert.workbook) return fail({ kind: 'failed', message: 'Couldn’t build the workbook' });
      try {
        const invalid = firstExcelEscapedCharacter(sheetName);
        if (invalid) {
          return fail({ kind: 'invalid', message: `The sheet name cannot hold ${codePointLabel(invalid)}` });
        }
        const bytes = await convert.workbook(exportDocument(sheetName, rows));
        return ok({ bytes: restoreExportText(bytes, exportSheetName(sheetName), rows), ext: 'xlsx' });
      } catch (error) {
        return failedWith('Couldn’t build the workbook', error);
      }
    },
    // Extracts document text. The checklist importer checks its allowed formats before calling this reader.
    async text(bytes, name) {
      if (/\.pdf$/i.test(name)) {
        try {
          return ok(await pdfLines(bytes));
        } catch (error) {
          return failedAs('invalid', 'That PDF could not be read', error);
        }
      }
      // LibreOffice would read any bytes as plain text, so a file that is not what its name says is refused first
      const zip = bytes[0] === 0x50 && bytes[1] === 0x4b; const ole = bytes[0] === 0xd0 && bytes[1] === 0xcf; const rtf = new TextDecoder().decode(bytes.slice(0, 5)) === '{\\rtf';
      const fits = /\.(docx|docm|odt)$/i.test(name) ? zip : /\.doc$/i.test(name) ? ole || rtf : /\.rtf$/i.test(name) ? rtf : false;
      if (!convert.text || !fits) return fail({ kind: 'invalid', message: 'That file could not be read' });
      const dir = makeStagingFolder(os.tmpdir());
      try { const file = path.join(dir, `list${path.extname(name).toLowerCase()}`); fs.writeFileSync(file, bytes); return ok(await convert.text(file)); }
      catch (error) {
        return failedAs('invalid', 'That file could not be read', error);
      }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
    ...(convert.document ? { async document(fodt: string) {
      try {
        return ok(await convert.document!(fodt));
      } catch (error) {
        return failedWith('Couldn’t make the deal memo', error);
      }
    } } : {}),
  };
}

/** Restore characters the intermediary ODF cannot carry without alteration (#1153). */
function restoreExportText(bytes: Uint8Array, sheet: string, rows: (string | number)[][]): Uint8Array {
  const steps: SheetEdit[] = [];
  for (const [row, cells] of rows.entries()) {
    for (const [col, value] of cells.entries()) {
      if (typeof value === 'string' && firstExcelEscapedCharacter(value)) {
        steps.push({ kind: 'cell', row, col, value });
      }
    }
  }
  return steps.length ? editXlsx(bytes, sheet, steps) : bytes;
}

/** a workbook's or CSV's own content refusing a step (a formula, a totals row, invalid text) will do so again */
function refusingContent<T>(edit: () => T): T {
  try {
    return edit();
  } catch (error) {
    throw refusal(error as Error);
  }
}

export const directXlsx = (ext: string, bytes: Uint8Array): boolean =>
  /^\.xls[xm]$/i.test(ext) && bytes[0] === 0x50 && bytes[1] === 0x4b;

/**
 * A Q&A log with `steps` made in it, as bytes of the same kind of file. An .xlsx or .xlsm is edited directly, so
 * every part but the cells written stays byte for byte; a CSV keeps its lines, quoting and encoding; anything else
 * (.xls, .ods) goes through LibreOffice, which saves the whole workbook again. The file given is never written to.
 */
export async function editLog(convert: Converter, file: string, sheet: string, steps: SheetEdit[]): Promise<Uint8Array> {
  const ext = path.extname(file).toLowerCase(); const bytes = new Uint8Array(fs.readFileSync(file));
  if (ext === '.csv') return refusingContent(() => encodeLike(editCsv(decodeText(bytes), steps), bytes));
  if (directXlsx(ext, bytes)) {
    return refusingContent(() => editXlsx(bytes, sheet, steps));
  }
  if (!convert.edit) throw new Error('This kind of spreadsheet can’t be written to here');
  return convert.edit(file, sheet, steps);
}
