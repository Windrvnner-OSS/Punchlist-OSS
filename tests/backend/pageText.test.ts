// @vitest-environment node
// The text of a cited page or cell, for confirming a quote.
import { describe, it, expect } from 'vitest';
import { FA, MODEL, NOTES, folder, idOf, pc, put, tmp, val } from './docsKit';
import path from 'node:path';
import { pageTextReader } from '../../src/backend/pageText';
import type { Sheet } from '../../src/domain/sheets';

const CSV = 'Lender,Margin\nAcme,"SOFR\n+ 2.5%"\nBeta,3%\n';

const indexAll = async (x: ReturnType<typeof pc>, vdr: string) => {
  val(await x.docs.index('d1', [folder(vdr)]));
  await x.docs.settled('d1');
};

describe('the text of a cited page or cell', () => {
  const room = async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    put(vdr, '01 Legal/Credit Agreement.pdf', FA);
    put(vdr, '03 Financial/Model v12.xlsx', MODEL);
    put(vdr, '03 Financial/Notes.docx', NOTES);
    put(vdr, '03 Financial/Debt.csv', CSV);
    const a = pc(root, 'office', undefined, { index: true });
    await indexAll(a, vdr);
    return a;
  };
  it('gives a PDF page its own text', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(FA), 'p. 2')).toContain('credit agreement, page 2');
  });
  it('gives a page of a Word file as converted to PDF', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(NOTES), 'p. 3')).toContain('converted from Notes.docx, page 3');
  });
  it('gives a spreadsheet cell as the file shows it, whatever the case or dollar signs of the place', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(MODEL), 'Debt!B3')).toBe('3');
    expect(await a.docs.pageText('d1', idOf(MODEL), 'debt!$C$3')).toBe('4.5');
  });
  it('gives a .csv cell without the file being held whole, quoted line breaks kept', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(CSV), 'Sheet1!B2')).toBe('SOFR\n+ 2.5%');
    expect(await a.docs.pageText('d1', idOf(CSV), 'sheet1!$A$3')).toBe('Beta');
    expect(await a.docs.pageText('d1', idOf(CSV), 'Sheet1!C2')).toBeNull();
    expect(await a.docs.pageText('d1', idOf(CSV), 'Other!A1')).toBeNull();
  });
  it('gives nothing for a page, cell, sheet or document that is not there', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(FA), 'p. 9')).toBeNull();
    expect(await a.docs.pageText('d1', idOf(MODEL), 'Nope!B3')).toBeNull();
    expect(await a.docs.pageText('d1', idOf(MODEL), 'Debt!Z99')).toBeNull();
    expect(await a.docs.pageText('d1', 'doc_missing', 'p. 1')).toBeNull();
  });
  it('reads a cold workbook once for cells asked at the same time, and again after a read that threw', async () => {
    let reads = 0;
    let failing = true;
    const sheet: Sheet = { name: 'Debt', grid: [['Margin', 'SOFR + 2.5%']] };
    const read = pageTextReader({
      record: (_d, docId) => ({ docId, name: 'Model.xlsx' }),
      locate: async () => '/model.xlsx',
      paged: () => false,
      pdfOf: async (_d, _doc, at) => at,
      discard: () => {},
      sheetsOf: async () => {
        reads++;
        if (failing) throw new Error('busy');
        return [sheet];
      },
    });
    const asks = () => Promise.all(['Debt!A1', 'Debt!B1', 'Debt!A1'].map((cell) => read('d1', 'doc_1', cell)));
    expect(await asks()).toEqual([null, null, null]);
    expect(reads).toBe(1);
    failing = false;
    expect(await asks()).toEqual(['Margin', 'SOFR + 2.5%', 'Margin']);
    expect(reads).toBe(2);
  });
});
