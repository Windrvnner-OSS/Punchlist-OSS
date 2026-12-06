/**
 * Spreadsheets through LibreOffice, shipped in the app: any spreadsheet in (.xlsx, .xlsm, .xls, .xlsb, .ods, .csv),
 * .xlsx out, and the deal memo out as Word and PDF. The app has no spreadsheet library of its own.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { type Converter } from './convert';
import { convertedOnce } from './convertedOnce';
import { pdfLines } from './pdfText';
import type { SpreadsheetCodec } from '../ports';
import { failedAs, failedWith, ok, fail } from '../domain/result';
import {
  cellsAsShown, encodeLike, exportDocument, isWorkbook, readCsv, tableFrom,
} from '../domain/sheets';
import type { Sheet, SheetEdit } from '../domain/sheets';
import { editCsv } from '../domain/csvEdit';
import { decodeText } from '../domain/textEncoding';
import { editXlsx } from './xlsxEdit';
import { refusal } from './refusal';

/** How many workbooks' converted cells are kept: a paged read of one file, or two being compared, never reconvert. */
const CONVERTED_KEPT = 2;

async function convertWorkbook(convert: Converter, bytes: Uint8Array, ext: string): Promise<Sheet[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-import-'));
  try {
    const file = path.join(dir, `import${ext}`);
    fs.writeFileSync(file, bytes);
    // cells as the file shows them; a real date cell stays YYYY-MM-DD, which is how the import reads a date
    return cellsAsShown(await convert.sheets!(file), await convert.sheets!(file, true));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function libreOfficeSheets(convert: Converter): SpreadsheetCodec {
  const converted = convertedOnce<Sheet[]>(CONVERTED_KEPT);
  const workbookSheets = (bytes: Uint8Array, name: string) => {
    const ext = path.extname(name).toLowerCase() || '.xlsx';
    return converted(bytes, ext, () => convertWorkbook(convert, bytes, ext));
  };
  return {
    async read(bytes, name, opts) {
      if (/\.csv$/i.test(name)) return readCsv(bytes, opts);
      if (!isWorkbook(bytes) || !convert.sheets) return fail({ kind: 'invalid', message: 'That file could not be read as a spreadsheet' });
      try {
        const t = tableFrom(await workbookSheets(bytes, name), opts);
        return t ? ok(t) : fail({ kind: 'invalid', message: 'The file has no rows' });
      } catch (error) {
        return failedAs('invalid', 'That file could not be read as a spreadsheet', error);
      }
    },
    async write(sheetName, rows) {
      if (!convert.workbook) return fail({ kind: 'failed', message: 'Couldn’t build the workbook' });
      try {
        return ok({ bytes: await convert.workbook(exportDocument(sheetName, rows)), ext: 'xlsx' });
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
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-list-'));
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

/** a workbook's or CSV's own content refusing a step (a formula, a totals row, invalid text) will do so again */
function refusingContent<T>(edit: () => T): T {
  try {
    return edit();
  } catch (error) {
    throw refusal(error as Error);
  }
}

/**
 * A Q&A log with `steps` made in it, as bytes of the same kind of file. An .xlsx or .xlsm is edited directly, so
 * every part but the cells written stays byte for byte; a CSV keeps its lines, quoting and encoding; anything else
 * (.xls, .ods) goes through LibreOffice, which saves the whole workbook again. The file given is never written to.
 */
export async function editLog(convert: Converter, file: string, sheet: string, steps: SheetEdit[]): Promise<Uint8Array> {
  const ext = path.extname(file).toLowerCase(); const bytes = new Uint8Array(fs.readFileSync(file));
  if (ext === '.csv') return refusingContent(() => encodeLike(editCsv(decodeText(bytes), steps), bytes));
  if ((ext === '.xlsx' || ext === '.xlsm') && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return refusingContent(() => editXlsx(bytes, sheet, steps));
  }
  if (!convert.edit) throw new Error('This kind of spreadsheet can’t be written to here');
  return convert.edit(file, sheet, steps);
}
