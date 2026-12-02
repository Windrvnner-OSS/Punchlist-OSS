// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { pdfLines, pdfPageTexts } from '../../src/backend/pdfText';
import { pdf } from './docsKit';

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
