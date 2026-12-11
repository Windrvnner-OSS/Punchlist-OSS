import { expect, it, vi } from 'vitest';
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

it('sends a workbook outline and late matching rows in a single folder batch', async () => {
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
      return JSON.stringify({ text: '', sources: [] });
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

  const open = vi.spyOn(AgentRun.prototype, 'open');
  try {
    val(await ai.answer(ask('Review convertible debenture terms.')));
    const sent = open.mock.results.find(({ value }) => value?.rec.docId === record.docId)?.value;
    expect(sent).toBeDefined();
    expect.soft(sent.workbook?.shown).toBeDefined();
    expect.soft(projectedCellWasShown(sent, 'Schedule 20!A5000')).toBe(false);
    expect.soft(projectedCellWasShown(sent, 'Schedule 20!A4600')).toBe(true);
  } finally {
    open.mockRestore();
  }
  expect(batches).toHaveLength(1);
  expectWorkbookProjection(batches[0].files[0].text);
  const handle = tag(batches[0], record);
  const finding = turns[1].prompt;
  expect.soft(finding).toContain(`Rectangles not shown for ${handle}`);
  expect(finding).toContain(
    `{"docs":["${handle}"],"sheet":"Schedule 20","rows":{"first":4802,"last":5000},"columns":{"first":1,"last":3}}`,
  );
});

function expectWorkbookProjection(text: string): void {
  for (let sheet = 1; sheet <= 20; sheet++) {
    expect(text).toContain(`"Schedule ${sheet}": 5000 rows x 3 columns, 0 comments`);
  }
  expect(text).toContain('4600: Mezzanine coupon\t109599\tBudget');
  expect(text).toContain('4800: Convertible debenture\t109799\tBudget');
  expect(text).not.toMatch(/^5000:/m);
}
