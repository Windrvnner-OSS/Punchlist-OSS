import { expect, it, vi } from 'vitest';
import { tooLong } from '../../src/backend/limits';
import { AgentRun } from '../../src/backend/agentRun';
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { projectedCellWasShown } from '../../src/backend/workbookReads';
import { Mem } from '../adapters/memRepo';
import { ask, doc, isTurn, tag, setup, val, type Call } from './aiKit';
import { isBatch } from './folderReadKit';
import { financialWorkbook } from './fixtures/financialWorkbook';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

function folderWorkbook(followUp: boolean, refusals = 0) {
  const sheets = financialWorkbook();
  sheets[19].grid[4599][0] = 'Mezzanine coupon';
  sheets[19].grid[4799][0] = 'Convertible debenture';
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const record = doc(1, 'Model.xlsx', { rel: 'Finance/Model.xlsx' });
  const batches: Call[] = [];
  const turns: Call[] = [];
  let asked = false;
  const svc = new StandInService((call) => {
    if (isBatch(call)) {
      batches.push(call);
      if (refusals >= 1 && batches.length === 2) throw tooLong('The provider refused this worksheet page.');
      if (refusals >= 2 && batches.length === 3) throw tooLong('The provider refused the recovery prompt.');
      return JSON.stringify(batchAnswer(followUp, tag(batches[0], record), batches.length));
    }
    if (isTurn(call)) {
      turns.push(call);
      if (!asked) {
        asked = true;
        return JSON.stringify({ tool: 'folder', folder: 'Finance', lookFor: 'Mezzanine coupon' });
      }
    }
    return JSON.stringify({ text: 'Review complete.', sources: [], order: [] });
  });
  svc.converse = undefined as never;
  const upload = svc.upload.bind(svc);
  const service = Object.assign(svc, {
    prepareWorkbook: directWorkbookReader(convert),
    async upload(file: Parameters<typeof upload>[0]) {
      return upload({ ...file, ...(await storable(file, convert, true)) });
    },
  });
  const { ai } = setup(() => ({}), { d1: [record] }, {
    service,
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(record.docId)
      ? [{ docId: record.docId, name: record.name, read: () => bytes }] : [],
  });

  return { ai, batches, turns, record };
}

function batchAnswer(followUp: boolean, handle: string, round: number) {
  if (!followUp) return { text: [], sources: [] };
  const range = requestedRow(handle, 4600);
  if (round === 1) return { text: 'Preliminary answer.', sources: [], ranges: [range] };
  if (round === 2) return { ranges: [requestedRow(handle, 4800)] };
  return { ranges: [range] };
}

it.each([false, true])('reads folder workbook pages (follow-up: %s)', async (followUp) => {
  const { ai, batches, turns, record } = folderWorkbook(followUp);
  const open = vi.spyOn(AgentRun.prototype, 'open');
  try {
    val(await ai.answer(ask('Review convertible debenture terms.')));
    const sent = open.mock.results.find(({ value }) => value?.rec.docId === record.docId)?.value;
    expect(sent).toBeDefined();
    expect.soft(sent.workbook?.shown).toBeDefined();
    expect.soft(projectedCellWasShown(sent, 'Schedule 20!A5000')).toBe(false);
    expect.soft(projectedCellWasShown(sent, 'Schedule 20!A4600')).toBe(followUp);
    expect.soft(projectedCellWasShown(sent, 'Schedule 20!A4800')).toBe(followUp);
    expect.soft(projectedCellWasShown(sent, 'Schedule 1!A666')).toBe(true);
  } finally {
    open.mockRestore();
  }
  expect(batches).toHaveLength(followUp ? 3 : 1);
  expectWorkbookProjection(batches[0].files[0].text);
  const handle = tag(batches[0], record);
  if (followUp) {
    expect(batches[0].prompt).toContain('"ranges"');
    expect(batches[1].files[0].text).toContain('4600: Mezzanine coupon');
    expect(batches[1].prompt).toMatch(/BEGIN DOCUMENT TEXT [^\n]+\n[^\n]*Preliminary answer\./);
    expect(batches[2].files[0].text).toContain('4800: Convertible debenture');
    expect(batches[2].prompt).toContain('Preliminary answer.');
  }
  const finding = turns[1].prompt;
  expect.soft(finding).toContain(`Rectangles not shown for ${handle}`);
  if (followUp) expect(finding).toContain('Preliminary answer.');
  expect(finding).toContain(
    JSON.stringify({ docs: [handle], sheet: 'Schedule 20', rows: { first: followUp ? 4801 : 2, last: 5000 },
      columns: { first: 1, last: 3 } }),
  );
});

it('retains the first answer after a requested folder page is refused', async () => {
  const { ai, batches, turns } = folderWorkbook(true, 1);
  val(await ai.answer(ask('Review convertible debenture terms.')));
  expect(batches).toHaveLength(3);
  expect(batches[2].files).toHaveLength(0);
  expect(batches[2].prompt).toContain('The provider refused this worksheet page.');
  expect(batches[2].prompt).toContain('"sheet":"Schedule 20","rows":{"first":4600,"last":4600}');
  expect(turns[1].prompt).toContain('Preliminary answer.');
  expect(turns[1].prompt).toContain('"first":2,"last":5000');
});

it('keeps a folder answer and both errors if its recovery prompt is refused too', async () => {
  const { ai, batches, turns } = folderWorkbook(true, 2);
  val(await ai.answer(ask('Review convertible debenture terms.')));
  expect(batches).toHaveLength(3);
  expect(turns[1].prompt).toContain('Preliminary answer.');
  expect(turns[1].prompt).toContain('The provider refused this worksheet page.');
  expect(turns[1].prompt).toContain('The provider refused the recovery prompt.');
});

function requestedRow(handle: string, row: number) {
  return { docs: [handle], sheet: 'Schedule 20', rows: { first: row, last: row }, columns: { first: 1, last: 3 } };
}

function expectWorkbookProjection(text: string): void {
  for (let sheet = 1; sheet <= 20; sheet++) {
    expect(text).toContain(`"Schedule ${sheet}": 5000 rows x 3 columns, 0 comments`);
  }
  expect(text).toContain('Sheet "Schedule 1" (rows 1–666, columns 1–3)');
  expect(text).not.toContain('Mezzanine coupon');
  expect(text).not.toContain('Convertible debenture');
  expect(text).not.toMatch(/^5000:/m);
}
