// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { pdfLines, pdfPageTexts } from '../../src/backend/pdfText';
import { pdfLook } from '../../src/backend/convert';
import { pdf, pdfObjects } from './docsKit';

describe('pdfPageTexts', () => {
  it('gives each page its own text, in page order', async () => {
    const pages = await pdfPageTexts(pdf('credit agreement', 3));
    expect(pages).toHaveLength(3);
    expect(pages[1]).toContain('credit agreement, page 2');
    expect(pages[1]).not.toContain('page 1');
  });
  it('is what pdfLines joins with a line break', async () => {
    const bytes = pdf('credit agreement', 3);
    expect((await pdfPageTexts(bytes)).join('\n')).toBe(await pdfLines(bytes));
  });
});

it('indexes a saved text field and a sticky note on their PDF page', async () => {
  const bytes = pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R 5 0 R] >>',
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (Borrower) /V (Harbor Holdings) /Rect [1 1 60 20] >>',
    '<< /Type /Annot /Subtype /Text /Contents (Pending consent) /Rect [10 30 30 50] >>',
  ]);
  expect.soft(await pdfPageTexts(bytes)).toEqual(['Pending consent\nHarbor Holdings']);
  expect((await pdfLook(bytes)).texts).toEqual(['Pending consent\nHarbor Holdings']);
});
