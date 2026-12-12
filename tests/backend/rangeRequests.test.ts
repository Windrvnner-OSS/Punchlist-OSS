import { expect, it } from 'vitest';
import { pageWorkbook } from '../../src/backend/modelWorkbook';
import { parseRangeRequests, readRequestedRanges, withRangeCoverage } from '../../src/backend/rangeRequests';
import { projectedCellWasShown } from '../../src/backend/workbookReads';
import { resultValue } from '../../src/domain/result';
import { directWorkbookReader } from '../../src/backend/modelDocuments';
import { financialWorkbook } from './fixtures/financialWorkbook';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';
import { doc } from './reviewKit';

it('sends comments for cells counted as shown in the outline', () => {
  const sheets = [
    { name: 'Amounts', grid: Array.from({ length: 2000 }, () => ['Amount']) },
    { name: 'Terms', grid: [['Coupon']] },
  ];
  const comments = [{ sheet: 'Terms', cell: 'A1', by: 'Reviewer', at: '', text: 'Spread steps up after year five.' }];
  const page = resultValue(pageWorkbook({ sheets, comments }, 2000));
  expect(page.text).toContain('Terms!A1 by Reviewer: Spread steps up after year five.');
});

it('reads a slice at deal scale and deduplicates requests over the union of pages', async () => {
  const sheets = financialWorkbook();
  const file = { name: 'Schedules.xlsx', bytes: modelWorkbookFixture(sheets) };
  const read = directWorkbookReader(Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets }));
  const rec = doc(1, file.name);
  const sent = [{ dealId: 'd1', rec, workbook: resultValue(await read(file)) }];
  const range = { sheet: 'Schedule 12', rows: { first: 4600, last: 4650 }, columns: { first: 1, last: 3 } };
  const request = { docs: [rec.docId], ...range };
  const handled = new Set<string>();
  const resolve = (handle: string) => handle === rec.docId ? sent[0] : undefined;
  const prepare: Parameters<typeof readRequestedRanges>[2] = (_doc, options) => read(file, options);
  const fetch = (ranges: unknown[]) =>
    readRequestedRanges(parseRangeRequests({ ranges }), resolve, prepare, sent, handled);
  const { added, notes } = await fetch([request]);
  expect(notes).toEqual([]);
  expect(added[0].workbook?.text).toMatch(/^4600:/m);
  const merged = withRangeCoverage(added[0], sent);
  expect(projectedCellWasShown(merged, 'Schedule 12!C4650')).toBe(true);
  expect(projectedCellWasShown(merged, 'Schedule 12!C4651')).toBe(false);
  if (merged.workbook) sent[0].workbook = merged.workbook;
  const subset = { ...request, rows: { first: 4601, last: 4602 } };
  expect(await fetch([request, subset])).toEqual({ added: [], notes: [] });
  const missing = { ...request, sheet: 'Absent' };
  expect((await fetch([missing])).notes[0]).toContain('The requested sheet does not exist.');
  expect(await fetch([missing])).toEqual({ added: [], notes: [] });
});
