import { expect, it, vi } from 'vitest';
import { AgentRun } from '../../src/backend/agentRun';
import { projectedCellWasShown } from '../../src/backend/workbookReads';
import { inlineDocuments } from '../../src/backend/inlineDocuments';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import type { Sheet } from '../../src/domain/sheets';
import type { Converter } from '../../src/backend/convert';
import { Mem } from '../adapters/memRepo';
import { ask, doc, setup, val } from './aiKit';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

const record = doc(1, 'Model.xlsx', { summary: 'A workbook.' });
const handle = record.docId;
const read = (fields: object = {}) => ({ tool: 'read', docs: [`vdr/${record.name}`], ...fields });
const answer = { text: 'Research complete.' };

function chat(grids: Sheet[], replies: object[], bytes = modelWorkbookFixture(grids), kept = false) {
  const convert: Converter = Object.assign(async () => '', { id: 'stand-in', sheets: async () => grids });
  const turns: { prompt: string; files: { id: string; text: string }[] }[] = [];
  const svc = new StandInService((call) => {
    turns.push(call);
    const reply = replies[turns.length - 1] ?? answer;
    if (reply instanceof Error) throw reply;
    return JSON.stringify(reply);
  });
  if (!kept) svc.converse = undefined as never;
  const service = Object.assign(svc, { prepareWorkbook: inlineDocuments(convert).prepareWorkbook });
  const { ai } = setup(() => answer, { d1: [record] }, {
    service,
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    pageText: async () => 'Category 0',
    wanted: async (_dealId, ids) =>
      ids.includes(handle) ? [{ docId: handle, name: record.name, read: () => bytes }] : [],
  });
  return { turns, run: async () => val(await ai.answer(ask('What is in the workbook?'))) };
}

it.each([1999, 2000, 2001])('pages the read tool at the 2,000-cell boundary for %i cells', async (size) => {
  const grid = Array.from({ length: size }, (_, i) => [`Entry ${i + 1}`]);
  const { turns, run } = chat([{ name: 'Inputs', grid }], [read(), answer]);
  await run();
  const [file] = turns[1].files;
  const last = Math.min(2000, size);
  expect(file.text.endsWith(`${last}: Entry ${last}`)).toBe(true);
  if (size === 2001) {
    expect(turns[1].prompt).toContain('"rows":{"first":2001,"last":2001},"columns":{"first":1,"last":1}');
  } else {
    expect(turns[1].prompt).not.toContain('Rectangles not shown');
  }
});

function largeWorkbook() {
  const grids = Array.from({ length: 20 }, (_, index) => {
    const name = `Schedule ${index + 1}`;
    const grid = Array.from({ length: 5000 }, (_, row) => [
      '', `${name}, entry ${row + 1}`, row === 1 ? 'two\r\nlines' : `Category ${row % 7}`,
    ]);
    grid[0] = [''];
    return { name, grid };
  });
  return { grids, bytes: modelWorkbookFixture(grids, true) };
}

it.each([false, true])('attaches separate late ranges with original coordinates in a kept conversation: %s',
async (kept) => {
  const { grids, bytes } = largeWorkbook();
  const { turns, run } = chat(grids, [read(), read({
    sheet: 'Schedule 20', rows: { first: 4999, last: 5000 }, columns: { first: 2, last: 3 },
  }), {
    text: 'The schedule lists Category 0. [^1]',
    sources: [{ doc: handle, sheet: 'Schedule 20', cell: 'C4999', quote: 'Category 0' }],
  }], bytes, kept);
  const result = await run();
  expect(result.sources).toMatchObject([{ docId: handle, loc: 'Schedule 20!C4999' }]);
  const [first] = turns[1].files;
  const [late] = turns[2].files;
  for (let i = 1; i <= 20; i++) {
    expect(first.text).toContain(`"Schedule ${i}": 5000 rows x 3 columns, ${i === 20 ? 1 : 0} comments`);
  }
  expect(first.text).toContain('1: \t\t\n2: \tSchedule 1, entry 2\ttwo\r\nlines');
  expect(first.text).toContain('666: \tSchedule 1, entry 666\tCategory 0');
  expect(first.text).not.toContain('667:');
  expect(turns[1].prompt).toContain('"rows":{"first":667,"last":5000},"columns":{"first":1,"last":3}');
  expect(late.id).not.toBe(first.id);
  expect(late.text).toContain('4999: Schedule 20, entry 4999\tCategory 0');
  expect(late.text).toContain('Schedule 20!C4999 by Reviewer & Co: Legacy1 & first\tnext\nline');
});

it('accepts the exact remainder of an oversized requested rectangle', async () => {
  const grid = Array.from({ length: 1300 }, (_, i) => [`Name ${i + 1}`, `Value ${i + 1}`]);
  const first = read({ sheet: 'Inputs', rows: { first: 100, last: 1300 }, columns: { first: 1, last: 2 } });
  const { turns, run } = chat([{ name: 'Inputs', grid }], [first, answer]);
  await run();
  const tail = turns[1].prompt.match(/\{"docs":\[.*?\],"sheet":.*?,"columns":\{.*?\}\}/)?.[0];
  expect(tail).toBe(JSON.stringify({
    docs: [handle], sheet: 'Inputs', rows: { first: 1100, last: 1300 }, columns: { first: 1, last: 2 },
  }));
  expect(turns[1].files[0].text).toMatch(/1099: Name 1099\tValue 1099$/);
  const next = chat([{ name: 'Inputs', grid }], [first, { tool: 'read', ...JSON.parse(tail!) }, answer]);
  await next.run();
  expect(next.turns[2].files[0].text).toContain('1100: Name 1100\tValue 1100');
  expect(next.turns[2].files[0].text).not.toContain('1099:');
  expect(next.turns[2].files[0].text).toMatch(/1300: Name 1300\tValue 1300$/);
});

it.each([
  [{ sheet: 'Missing' }, 'The requested sheet does not exist.'],
  [{ rows: { first: 0, last: 1 } }, 'Invalid sheet row range.'],
  [{ columns: { first: 2, last: 1 } }, 'Invalid sheet column range.'],
])('returns the sheet reader error for %j', async (fields, message) => {
  const { turns, run } = chat([{ name: 'Inputs', grid: [['Entry']] }], [read(fields), answer]);
  await run();
  expect(turns[1].prompt).toContain(message);
  expect(turns[1].files).toEqual([]);
});

it('uses tab order from the workbook when the display export returns a different order', async () => {
  const data = Array.from({ length: 2001 }, (_, index) => [`Entry ${index + 1}`]);
  const grids = [{ name: 'Later in file', grid: [['Later']] }, { name: 'First in file', grid: data }];
  const bytes = modelWorkbookFixture([...grids].reverse());
  const { turns, run } = chat(grids, [read(), answer], bytes);
  await run();
  const text = turns[1].files[0].text;
  expect(text.indexOf('"First in file"')).toBeLessThan(text.indexOf('"Later in file"'));
  expect(text).toContain('Sheet "First in file"');
  expect(text).not.toContain('Sheet "Later in file"');
});

it('starts a large workbook on the first sheet with data', async () => {
  const grid = Array.from({ length: 2001 }, (_, index) => [`Entry ${index + 1}`]);
  const { turns, run } = chat([{ name: 'Empty', grid: [['']] }, { name: 'Inputs', grid }], [read(), answer]);
  await run();
  expect(turns[1].files[0].text).toContain('Sheet "Inputs" (rows 1–2000, columns 1–1)');
  expect(turns[1].files[0].text).not.toContain('Sheet "Empty"');
});

it('keeps a workbook range uncitable when the provider rejects its attachment', async () => {
  const grid = Array.from({ length: 2001 }, (_, index) => [`Entry ${index + 1}`]);
  const refusal = Object.assign(new Error('The provider refused the attachment.'), { retryable: false });
  const late = read({ sheet: 'Inputs', rows: { first: 2001, last: 2001 } });
  const { turns, run } = chat([{ name: 'Inputs', grid }], [read(), late, refusal]);
  const opened = vi.spyOn(AgentRun.prototype, 'open');
  try {
    await expect(run()).rejects.toThrow('The provider refused the attachment.');
    expect(turns[2].files[0].text).toContain('2001: Entry 2001');
    const sent = opened.mock.results.find(({ value }) => value?.rec.docId === handle)?.value;
    expect(projectedCellWasShown(sent, 'Inputs!A2000')).toBe(true);
    expect(projectedCellWasShown(sent, 'Inputs!A2001')).toBe(false);
  } finally {
    opened.mockRestore();
  }
});

it('defers a second projection of the same workbook until the next turn', async () => {
  const grids = [{ name: 'Inputs', grid: [['First page']] }, { name: 'Rates', grid: [['Second page']] }];
  const second = read({ sheet: 'Rates' });
  const { turns, run } = chat(grids, [{ tool_calls: [read({ sheet: 'Inputs' }), second] }, second, answer]);
  await run();
  expect(turns[1].prompt).toContain('Not attached: ask again after this turn');
  expect(turns[1].files.map(({ text }) => text)).toEqual([expect.stringContaining('1: First page')]);
  expect(turns[2].files.map(({ text }) => text)).toEqual([expect.stringContaining('1: Second page')]);
});
