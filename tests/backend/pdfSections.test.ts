// @vitest-environment node
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { cutPages, sectionRanges } from '../../src/backend/pdfSections';

/** a PDF whose page n is n + 100 points wide, so a cut shows which pages it kept */
async function numberedPdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let n = 1; n <= pages; n++) doc.addPage([n + 100, 200]);
  return doc.save();
}

describe('#49 a report too long for the model is read in sections (#119)', () => {
  it('a report of up to 200 pages is one section, which sectioning cannot shorten', () => {
    expect(sectionRanges(200)).toEqual([{ from: 1, to: 200 }]);
  });

  it('sections of 200 pages overlap by 10 and the last ends at the final page', () => {
    expect(sectionRanges(450)).toEqual([
      { from: 1, to: 200 }, { from: 191, to: 390 }, { from: 381, to: 450 },
    ]);
  });

  it('every page is in a section, at deal scale', () => {
    const pages = 2_337;
    const covered = new Set(sectionRanges(pages).flatMap(({ from, to }) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i)));
    expect(covered.size).toBe(pages);
  });

  it('cuts the pages asked for and no others', async () => {
    const cut = await PDFDocument.load(await cutPages(await numberedPdf(450), 191, 390));
    expect(cut.getPageCount()).toBe(200);
    expect(cut.getPage(0).getWidth()).toBe(291);
    expect(cut.getPage(199).getWidth()).toBe(490);
  });
});
