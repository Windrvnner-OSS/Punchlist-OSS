import { PDFDocument } from 'pdf-lib';

/** Decision (#119): a PDF a service refuses as too long is sent in sections of up to 200 pages, 10 pages overlapping. */
export const SECTION_PAGES = 200;
export const SECTION_OVERLAP = 10;

export interface PageRange { from: number; to: number }

/** The sections of a document of `pages` pages, each starting `SECTION_OVERLAP` pages before the last one ended. */
export function sectionRanges(pages: number): PageRange[] {
  const ranges: PageRange[] = [];
  for (let from = 1; ; from += SECTION_PAGES - SECTION_OVERLAP) {
    const to = Math.min(from + SECTION_PAGES - 1, pages);
    ranges.push({ from, to });
    if (to === pages) return ranges;
  }
}

/** A PDF of pages `from` to `to` (1-based, both included) of `bytes`, cut in code with no model involved. */
export async function cutPages(bytes: Uint8Array, from: number, to: number): Promise<Uint8Array> {
  const source = await PDFDocument.load(bytes);
  const section = await PDFDocument.create();
  const indices = Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i);
  for (const page of await section.copyPages(source, indices)) section.addPage(page);
  return section.save();
}
