// @vitest-environment node
// A model-read worksheet lists its omitted lines by the worksheet's own row numbers, and `bringIn` takes those rows.
import { describe, expect, it } from 'vitest';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { ReviewChecklistImport } from '../../src/app/actions/checklistReview';
import { ok, resultValue } from '../../src/domain/result';
import { checklistSpreadsheet } from '../fixtures/checklistSpreadsheet';
import { recoveryApp } from './recoveryKit';

const HEADER_ROW = 4;
const ITEMS = 300;
const GAP_AFTER = 100;
/** Position 1 is the heading line; the item at position p is rows[p - 2], and the sheet's blank row 105 is skipped. */
const rowNumbers = Array.from({ length: ITEMS }, (_, at) => HEADER_ROW + 1 + at + (at >= GAP_AFTER ? 1 : 0));
const rows = rowNumbers.map((row) => [`Provide the executed agreement written on row ${row}`]);
const LEFT_POSITIONS = [3, 150, 301];
const leftRows = LEFT_POSITIONS.map((position) => rowNumbers[position - 2]);

function reading() {
  const reads = [{ n: 1, k: 'columns' as const }, ...rows.map((_, at) => ({
    n: at + 2, k: LEFT_POSITIONS.includes(at + 2) ? 'left' as const : 'item' as const,
  }))];
  const source = {
    kind: 'file' as const, file: 'Checklist.xlsx', columns: ['Request'], rows, rowNumbers, headerRow: HEADER_ROW,
  };
  return { source, reads };
}

async function review(bringIn?: number[]) {
  const { store } = recoveryApp();
  await store.boot();
  const input = { layer: 'broad' as const, reading: reading(), bringIn, askSame: false, askReword: false };
  return ReviewChecklistImport.run(store, input);
}

describe('omitted lines of a model-read worksheet', () => {
  it('are listed by worksheet row, not by position in the read', async () => {
    const result = await review();
    if (!result.ok) throw new Error(result.error.message);
    expect(leftRows).toEqual([6, 154, 305]);
    const lines = leftRows.map((line) => ({ line, text: expect.stringContaining(`row ${line}`) }));
    expect(result.value.left).toEqual(lines);
    expect(result.value.omissions).toEqual(lines.map((row) => ({ ...row, included: false })));
    expect(result.value.review.items).toHaveLength(ITEMS - LEFT_POSITIONS.length);
  });

  it('are brought in by the worksheet row that the review showed', async () => {
    const result = await review([leftRows[1]]);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.review.items).toHaveLength(ITEMS - LEFT_POSITIONS.length + 1);
    expect(result.value.omissions.map(({ line, included }) => [line, included]))
      .toEqual(leftRows.map((line) => [line, line === leftRows[1]]));
    expect(result.value.left.map(({ line }) => line)).toEqual([leftRows[0], leftRows[2]]);
  });

  it('refuse a number that is an omitted position but not an omitted row', async () => {
    const result = await review([LEFT_POSITIONS[1]]);
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });
});

describe('omitted lines of a worksheet file read by the model', () => {
  it('are listed by sheet row, below the preamble and across a blank row, and brought in by that row', async () => {
    const { store } = recoveryApp();
    await store.boot();
    const requests = Array.from({ length: 300 }, (_, at) => `Provide agreement ${at + 1}`);
    requests[149] = 'Note for counsel only';
    const sheet = ['Project checklist', 'Prepared for counsel', '', 'Request'];
    const csv = [...sheet, ...requests.slice(0, 100), '', ...requests.slice(100)].join('\n');
    store.services.fs.readPath = async () => ok({ name: 'Checklist.csv', bytes: new TextEncoder().encode(csv) });
    store.services.sheets = checklistSpreadsheet;
    store.services.ai.readList = async ({ lines }) => ok({
      lines: lines.map((text, at) => ({
        n: at + 1, k: at === 0 ? 'columns' as const : text.startsWith('Note') ? 'left' as const : 'item' as const,
      })),
    });
    const input = { layer: 'broad' as const, path: 'Checklist.csv', headerRow: 4, askSame: false, askReword: false };
    const preview = resultValue(await PreviewChecklistImport.run(store, input));
    const noteRow = sheet.length + 150 + 1;
    expect(preview.left).toEqual([{ line: noteRow, text: 'Note for counsel only' }]);
    expect(preview.items).toHaveLength(299);
    const brought = resultValue(await PreviewChecklistImport.run(store, { ...input, bringIn: [noteRow] }));
    expect(brought.items).toHaveLength(300);
    expect(brought.omissions).toEqual([{ line: noteRow, text: 'Note for counsel only', included: true }]);
  });
});
