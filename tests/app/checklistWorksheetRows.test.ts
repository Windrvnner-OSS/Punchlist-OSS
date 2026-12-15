// @vitest-environment node
// A model-read worksheet lists its omitted lines by the worksheet's own row numbers, and `bringIn` takes those rows.
import { chained } from '../../src/domain/errors';
import { describe, expect, it } from 'vitest';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { ReviewChecklistImport } from '../../src/app/actions/checklistReview';
import { ok, resultValue } from '../../src/domain/result';
import { checklistSpreadsheet } from '../fixtures/checklistSpreadsheet';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp } from './recoveryKit';

const HEADER_ROW = 4;
const ITEMS = 2000;
const GAP_AFTER = 100;
/** Position 1 is the heading line; the item at position p is rows[p - 2], and the sheet's blank row 105 is skipped. */
const rowNumbers = Array.from({ length: ITEMS }, (_, at) => HEADER_ROW + 1 + at + (at >= GAP_AFTER ? 1 : 0));
const WORDING = portfolioQuestions().slice(0, ITEMS);
// each request names its worksheet row, which is what the omitted-line listing is checked against
const rows = rowNumbers.map((row, at) => [`${WORDING[at]} (row ${row})`]);
const LEFT_POSITIONS = [1, 3, 150, ITEMS + 1];
const leftRows = LEFT_POSITIONS.map((position) => position === 1 ? HEADER_ROW : rowNumbers[position - 2]);

function reading() {
  const reads = [{ n: 1, k: 'left' as const }, ...rows.map((_, at) => ({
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

const textOf = (line: number) => line === HEADER_ROW ? 'Request' : expect.stringContaining(`row ${line}`);
const shown = leftRows.map((line) => ({ line, text: textOf(line) }));
const FOUND = ITEMS - (LEFT_POSITIONS.length - 1);

describe('omitted lines of a model-read worksheet', () => {
  it('are listed by worksheet row, the heading row included, not by position in the read', async () => {
    const result = await review();
    if (!result.ok) throw chained(result.error.message, result.error);
    expect(leftRows).toEqual([HEADER_ROW, 6, 154, ITEMS + 5]);
    expect(result.value.left).toEqual(shown);
    expect(result.value.omissions).toEqual(shown.map((row) => ({ ...row, included: false })));
    expect(result.value.review.items).toHaveLength(FOUND);
  });

  it.each([1, 2])('are brought in by the worksheet row that the review showed (omitted line %i)', async (which) => {
    const result = await review([leftRows[which]]);
    if (!result.ok) throw chained(result.error.message, result.error);
    expect(result.value.review.items).toHaveLength(FOUND + 1);
    expect(result.value.omissions.map(({ line, included }) => [line, included]))
      .toEqual(leftRows.map((line) => [line, line === leftRows[which]]));
    expect(result.value.left.map(({ line }) => line)).toEqual(leftRows.filter((_, at) => at !== which));
  });

  it('refuse a number that is an omitted position but not an omitted row', async () => {
    const result = await review([LEFT_POSITIONS[2]]);
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });

  it.each([
    ['fewer row numbers than rows', (numbers: number[]) => numbers.slice(1)],
    ['row numbers out of order', (numbers: number[]) => [numbers[1], numbers[0], ...numbers.slice(2)]],
    ['a row number at or above the heading', (numbers: number[]) => [HEADER_ROW, ...numbers.slice(1)]],
  ])('refuse a reading with %s', async (_name, change) => {
    const { store } = recoveryApp();
    await store.boot();
    const read = reading();
    const source = { ...read.source, rowNumbers: change(rowNumbers) };
    const input = { layer: 'broad' as const, reading: { ...read, source }, askSame: false, askReword: false };
    expect(ReviewChecklistImport.input.safeParse(input).success).toBe(false);
  });
});

describe('omitted lines of a worksheet file read by the model', () => {
  it('are listed by sheet row, below the preamble and across a blank row, and brought in by that row', async () => {
    const { store } = recoveryApp();
    await store.boot();
    const requests = Array.from({ length: ITEMS }, (_, at) => WORDING[at]);
    requests[149] = 'Note for counsel only';
    const sheet = ['Project checklist', 'Prepared for counsel', '', 'Request'];
    // the portfolio wording holds commas and quotes, so each CSV field is quoted
    const field = (text: string) => `"${text.replaceAll('"', '""')}"`;
    const csv = [...sheet, ...requests.slice(0, 100).map(field), '', ...requests.slice(100).map(field)].join('\n');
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
    expect(preview.items).toHaveLength(ITEMS - 1);
    const brought = resultValue(await PreviewChecklistImport.run(store, { ...input, bringIn: [noteRow] }));
    expect(brought.items).toHaveLength(ITEMS);
    expect(brought.omissions).toEqual([{ line: noteRow, text: 'Note for counsel only', included: true }]);
  });
});


it('reads each mapped request once for classification and once for the written worksheet', async () => {
  const { store } = recoveryApp();
  await store.boot();
  let reads = 0;
  const mapped = Array.from({ length: 2_100 }, (_, at) => {
    const row = [at % 20 === 0 ? '' : `Request ${at + 1}`];
    const value = row[0];
    Object.defineProperty(row, 0, { get: () => {
      reads++;
      return value;
    } });
    return row;
  });
  try {
    const result = resultValue(await ReviewChecklistImport.runParsed(store, {
      layer: 'broad', askSame: false, askReword: false,
      reading: { source: {
        kind: 'file', file: 'Checklist.xlsx', columns: ['Request'], rows: mapped, headerRow: 1,
        mapping: { item: 0, section: null },
      } },
    }));
    expect(result.skipped).toBe(105);
    expect(result.left[0]).toEqual({ line: 2, text: '' });
    expect(reads).toBe(4_200);
  } finally {
    store.dispose();
  }
});
