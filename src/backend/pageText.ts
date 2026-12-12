/**
 * The text used to check a citation: Word's own text when selected, a converted page, or a spreadsheet cell.
 * Recent reads are kept so repeated citations share the same text. A failed read is tried again.
 */
import fs from 'node:fs';
import { pageSpanOf } from '../domain/cite';
import { cellPlace, cellText, CSV_SHEET, sameSheetName, type Sheet } from '../domain/sheets';
import { control } from '../control';
import { pdfPageTexts } from './pdfText';
import { csvCellAt } from './csvFile';
import { officeText, usesWordQuoteText, WORD_OLD } from './officeText';
import { evictRejected } from './evictRejected';

/** what the reader needs of the document service: where a document is, and how to read it */
interface PageTextSource<Doc extends { docId: string; name: string }> {
  record(dealId: string, docId: string): Doc | undefined;
  /** where the document's file is on this PC now, or null */
  locate(dealId: string, doc: Doc): Promise<string | null>;
  /** whether the document is read in pages (a PDF, or converted to one) rather than in cells */
  paged(name: string): boolean;
  /** the PDF a paged document is shown as; a converted copy is made if need be */
  pdfOf(dealId: string, doc: Doc, at: string): Promise<string>;
  indexedPdfBytes?(doc: Doc, at: string): Promise<Uint8Array>;
  /** drop a converted copy that is no longer needed */
  discard(docId: string): void;
  sheetsOf(at: string, doc: Doc): Promise<Sheet[]>;
  withVerifiedFile?<T>(doc: Doc, at: string, read: (file: string) => Promise<T>): Promise<T>;
  /** the converter's text export of a .doc or .rtf file */
  wordTextOf?(at: string): Promise<string>;
}

/**
 * `read`'s result, kept by `key` among the last `openPdfsKept` asked for. The pending read is what is kept, so
 * concurrent callers share one read; a read that throws is dropped, and tried again by the next caller.
 */
function keptRead<T>(kept: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const hit = kept.get(key);
  const made = hit ?? read();
  if (hit) kept.delete(key);
  kept.set(key, made);
  if (!hit) evictRejected(kept, key, made, 'reading the text of a page');
  while (kept.size > control.limits.openPdfsKept) kept.delete(kept.keys().next().value as string);
  return made;
}

/** a cell of a .csv file, whose one sheet is "Sheet1" (`documents.ts` names it so), read without holding the file */
async function csvCell(at: string, loc: string): Promise<string | null> {
  const place = cellPlace(loc);
  return place && sameSheetName(place.sheet, CSV_SHEET) ? csvCellAt(at, place.row, place.column) : null;
}

/** Word quote text comes from the XML parts or the converter, depending on the format. */
async function readWordText(
  at: string, name: string, convertText?: (at: string) => Promise<string>,
): Promise<string | null> {
  if (WORD_OLD.test(name)) return convertText?.(at) ?? null;
  return officeText(fs.readFileSync(at), name, true).text;
}

/**
 * Read the document, page ("p. 12"), or cell ("Debt!B3") used to check a quote. Null means there is no such place
 * to read. A read that fails throws its error, which the caller keeps and tries again (quoteCheck.ts).
 */
export function pageTextReader<Doc extends { docId: string; name: string }>(from: PageTextSource<Doc>) {
  const pagesKept = new Map<string, Promise<string[]>>();
  const sheetsKept = new Map<string, Promise<Sheet[]>>();
  const wordsKept = new Map<string, Promise<string | null>>();
  const pagesOf = (dealId: string, doc: Doc, at: string) => keptRead(pagesKept, doc.docId, async () => {
    const pdf = await from.pdfOf(dealId, doc, at);
    try {
      const bytes = pdf === at && from.indexedPdfBytes ? await from.indexedPdfBytes(doc, at) : fs.readFileSync(pdf);
      return await pdfPageTexts(bytes);
    } finally {
      if (pdf !== at) from.discard(doc.docId);
    }
  });
  return async (dealId: string, docId: string, loc: string): Promise<string | null> => {
    const doc = from.record(dealId, docId);
    // null means there is no such place to read; a read that fails throws, so the caller can tell the two apart
    const at = doc ? await from.locate(dealId, doc) : null;
    if (!doc || !at) return null;
    if (/\.csv$/i.test(at)) return csvCell(at, loc);
    if (!from.paged(doc.name)) {
      return cellText(await keptRead(sheetsKept, doc.docId, () => from.sheetsOf(at, doc)), loc);
    }
    const span = pageSpanOf(loc);
    if (span === null) return null;
    if (usesWordQuoteText(doc.name)) {
      const read = (file: string) => readWordText(file, doc.name, from.wordTextOf);
      return await keptRead(wordsKept, docId, () => from.withVerifiedFile?.(doc, at, read) ?? read(at));
    }
    const pages = (await pagesOf(dealId, doc, at)).slice(span.from - 1, span.to);
    return pages.length ? pages.join('\n') : null;
  };
}
