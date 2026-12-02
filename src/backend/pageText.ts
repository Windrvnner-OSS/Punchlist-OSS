/**
 * The text of the page or cell a citation names, for confirming its quote (`confirmQuotes`). A paged document's pages
 * are read from the PDF it is shown as (a Word or PowerPoint file's converted copy), a spreadsheet's cell from its
 * sheets as the file shows them (a .csv is read a piece at a time, as indexing reads it, and the cell alone kept).
 * What was read of the last `openPdfsKept` documents is kept, so a check that cites many
 * places in one document reads it once; a read that throws keeps nothing and is tried again.
 */
import { pageOf } from '../domain/cite';
import { cellPlace, cellText, type Sheet } from '../domain/sheets';
import { control } from '../control';
import { pdfPageTexts } from './pdfText';
import { csvCellAt } from './csvFile';
import fs from 'node:fs';

/** what the reader needs of the document service: where a document is, and how to read it */
export interface PageTextSource<Doc extends { docId: string; name: string }> {
  record(dealId: string, docId: string): Doc | undefined;
  /** where the document's file is on this PC now, or null */
  locate(dealId: string, doc: Doc): Promise<string | null>;
  /** whether the document is read in pages (a PDF, or converted to one) rather than in cells */
  paged(name: string): boolean;
  /** the PDF a paged document is shown as; a converted copy is made if need be */
  pdfOf(dealId: string, doc: Doc, at: string): Promise<string>;
  /** drop a converted copy that is no longer needed */
  discard(docId: string): void;
  sheetsOf(at: string): Promise<Sheet[]>;
}

/**
 * `read`'s result, kept by `key` among the last `openPdfsKept` asked for. The pending read is what is kept, so
 * concurrent callers share one read; a read that throws is dropped, and tried again by the next caller.
 */
function keptRead<T>(kept: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const made = kept.get(key) ?? read();
  kept.delete(key);
  kept.set(key, made);
  made.catch(() => {
    if (kept.get(key) === made) kept.delete(key);
  });
  while (kept.size > control.limits.openPdfsKept) kept.delete(kept.keys().next().value as string);
  return made;
}

/** a cell of a .csv file, whose one sheet is "Sheet1" (`documents.ts` names it so), read without holding the file */
async function csvCell(at: string, loc: string): Promise<string | null> {
  const place = cellPlace(loc);
  return place && place.sheet.toLowerCase() === 'sheet1' ? csvCellAt(at, place.row, place.column) : null;
}

/**
 * The text of the page ("p. 12") or cell ("Debt!B3") a citation names, as the file has it; null when there is no such
 * page or cell, or the document cannot be read just now (so a quote there cannot be confirmed, and is tried again).
 */
export function pageTextReader<Doc extends { docId: string; name: string }>(from: PageTextSource<Doc>) {
  const pagesKept = new Map<string, Promise<string[]>>();
  const sheetsKept = new Map<string, Promise<Sheet[]>>();
  const pagesOf = (dealId: string, doc: Doc, at: string) => keptRead(pagesKept, doc.docId, async () => {
    const pdf = await from.pdfOf(dealId, doc, at);
    try {
      return await pdfPageTexts(fs.readFileSync(pdf));
    } finally {
      if (pdf !== at) from.discard(doc.docId);
    }
  });
  return async (dealId: string, docId: string, loc: string): Promise<string | null> => {
    const doc = from.record(dealId, docId);
    try {
      const at = doc ? await from.locate(dealId, doc) : null;
      if (!doc || !at) return null;
      if (/\.csv$/i.test(at)) return csvCell(at, loc);
      if (!from.paged(doc.name)) return cellText(await keptRead(sheetsKept, doc.docId, () => from.sheetsOf(at)), loc);
      const page = pageOf(loc);
      return page === null ? null : (await pagesOf(dealId, doc, at))[page - 1] ?? null;
    } catch {
      return null;
    }
  };
}
