/**
 * Turning a page-shaped file into a PDF, and counting a PDF's pages.
 *
 * A converter is a function from a file to a PDF in a given folder; it throws when the file will not convert
 * (password-protected, corrupt, or a type it does not know). LibreOffice is the only one (docs/decisions.md).
 * A converter's id is recorded with a document's pages: a PC whose converter differs (another LibreOffice version)
 * does not show or send those pages, since they could break in different places.
 */
import type { Sheet, SheetEdit } from '../domain/sheets';
import { evenSample } from './evenSample';
import type { ChangeList } from './officeMacro';
import { noted } from '../ports/errorNotes';

/** The converter ID records which converter produced the document’s page count. */
export type Converter = ((
  file: string,
  outDir: string,
  outName: string,
  info?: ConvertInfo,
  /** The document's own name for file-name fields when its attachment copy has another name. */
  shownAs?: string,
) => Promise<string>) & {
  id: string;
  /** Read every sheet in order. asShown keeps display formatting and formulas returns formula text. */
  sheets?: (file: string, asShown?: boolean, formulas?: boolean, preserveLineBreaks?: boolean) => Promise<Sheet[]>;
  /** Create an XLSX workbook from a flat OpenDocument spreadsheet. */
  workbook?: (fods: string) => Promise<Uint8Array>;
  /** Re-export an older workbook to XLSX for preview. */
  previewWorkbook?: (file: string) => Promise<Uint8Array>;
  /** Create a Word file and a PDF from a flat OpenDocument text file. */
  document?: (fodt: string) => Promise<{ docx: Uint8Array; pdf: Uint8Array }>;
  /** Write values into a spreadsheet copy and return its bytes. */
  edit?: (file: string, sheet: string, steps: SheetEdit[]) => Promise<Uint8Array>;
  /** Extract word-processing text, keeping paragraph breaks and list numbering. */
  text?: (file: string) => Promise<string>;
  /** List tracked changes and comments. */
  changes?: (file: string) => Promise<ChangeList>;
};

/** Counts reported by the converter for a Word file. */
export interface ConvertInfo {
  tracked?: number;
  comments?: number;
  commentText?: string;
}

export { libreOfficeConverter, shortExt } from './libreOfficeConverter';
export { holdFolder } from './libreOfficeProfile';
export { editJob, readChangeList, type ChangeList } from './officeMacro';

/**
 * How many pages a PDF has, and the text of a spread of them: every page of a short document, and `sample` pages spaced
 * evenly through a long one, which is enough to count its words by and keeps indexing quick. A page with no text layer
 * (a scan) gives no text. Throws when the PDF cannot be opened (corrupt, or locked with a password). `texts`, the text
 * of each page read (the first is page one), is undefined when a page's text could not be read: a failed read is
 * not "no text", and no part of the text stands in for the whole (#1056).
 */
export async function pdfLook(
  bytes: Uint8Array, sample = 40,
): Promise<{ pages: number; texts: string[] | undefined }> {
  const doc = await openPdf(bytes);
  try {
    const n = doc.numPages;
    const which = evenSample(Array.from({ length: n }, (_, i) => i + 1), sample);
    const text: string[] = [];
    for (const i of which) {
      try {
        const content = await (await doc.getPage(i)).getTextContent();
        text.push(content.items.map((x) => ('str' in x ? x.str : '')).join(' '));
      } catch (error) {
        noted(error, 'reading the text of a page');
        return { pages: n, texts: undefined };
      }
    }
    return { pages: n, texts: text };
  } finally { await doc.destroy(); }
}

async function openPdf(bytes: Uint8Array) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({
    data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false, verbosity: 0,
  }).promise;
}

function permanentPdfDefect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'InvalidPDFException' || error.name === 'PasswordException' || error.name === 'FormatError';
}

export async function pdfMetadata(bytes: Uint8Array) {
  let doc: Awaited<ReturnType<typeof openPdf>> | undefined;
  try {
    doc = await openPdf(bytes);
    return await doc.getMetadata();
  } catch (error) {
    // Record the read error before cleanup, which can fail independently.
    noted(error, 'reading PDF properties');
    return permanentPdfDefect(error) ? null : undefined;
  } finally {
    await doc?.destroy();
  }
}

/** How many pages a PDF has. Throws when it cannot be opened (corrupt, or locked with a password). */
export async function pdfPages(bytes: Uint8Array): Promise<number> {
  const doc = await openPdf(bytes);
  try { return doc.numPages; } finally { await doc.destroy(); }
}
