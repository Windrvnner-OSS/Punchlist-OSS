import { expect, it } from 'vitest';
import { carriedThread } from '../../src/app/threads';
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { projectedCellWasShown } from '../../src/backend/workbookReads';
import { withRangeCoverage } from '../../src/backend/rangeRequests';
import { KeptConversation } from '../../src/backend/agentTalk';
import type { ModelThread } from '../../src/ports/modelThread';
import { AgentRun } from '../../src/backend/agentRun';
import type { AgentKit, Sent } from '../../src/backend/agentKit';
import type { DocRecord } from '../../src/backend/documents';
import { pageWorkbook, wholeWorkbookPage, type WorkbookPage } from '../../src/backend/modelWorkbook';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { cellPlace, type Sheet } from '../../src/domain/sheets';
import { Mem } from '../adapters/memRepo';
import { expectOk } from '../expectOk';
import { ask, deal, doc, isFirstTurn, isTurn, searchFor, setup, val } from './aiKit';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

async function firstWorkbookPage() {
  const grid = Array.from({ length: 2001 }, (_, index) => [`Row ${index + 1}`]);
  const sheets: Sheet[] = [
    { name: 'Inputs', grid },
    { name: 'Summary', grid: [['Enterprise value $12m']] },
  ];
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const read = directWorkbookReader(convert);
  const page = await read({ name: 'Model.xlsx', bytes: modelWorkbookFixture(sheets) });
  expectOk(page);
  return page.value;
}

// #2248: a paged read names the rectangle it showed, so a cell past the page cannot be cited.
it('rejects a citation to a row past the first page of a paged workbook', async () => {
  const sent = { workbook: await firstWorkbookPage() } as Sent;
  expect(projectedCellWasShown(sent, 'Inputs!A2000')).toBe(true);
  expect(projectedCellWasShown(sent, 'Inputs!A2001')).toBe(false);
  expect(projectedCellWasShown(sent, 'Summary!A1')).toBe(true);
});

it('opens a workbook from search with only the cells on the uploaded first page citable', async () => {
  const record = doc(1, 'Model.xlsx', { summary: 'A workbook' });
  const grid = Array.from({ length: 2001 }, (_, index) => [`Row ${index + 1}`]);
  const sheets = [{ name: 'Inputs', grid }];
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const firstPage = await storable({ name: record.name, bytes }, convert, true);
  const reads: string[] = [];
  const service = new StandInService((call) => {
    if (isTurn(call)) {
      return JSON.stringify(isFirstTurn(call) ? searchFor('Model') : {
        text: [[{ sentence: 'First value.', cites: [1] }, { sentence: 'Last value.', cites: [2] }]],
        sources: [5, 2001].map((row) => ({
          doc: record.docId, sheet: 'Inputs', cell: `A${row}`, quote: grid[row - 1][0],
        })),
      });
    }
    if (call.prompt.startsWith('Documents:\n')) reads.push(...call.files.map(({ text }) => text));
    return JSON.stringify({ text: [[{ sentence: 'Read.', absent: true }]], sources: [] });
  });
  const upload = service.upload.bind(service);
  const direct = Object.assign(service, {
    converse: undefined,
    prepareWorkbook: directWorkbookReader(convert),
    async upload(file: Parameters<typeof upload>[0]) {
      return upload({ ...file, ...(await storable(file, convert, true)) });
    },
  });
  const { ai, repo } = setup(() => ({}), { d1: [record] }, {
    service: direct, keeper: new StoreKeeper(direct, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(record.docId)
      ? [{ docId: record.docId, name: record.name, read: () => bytes }] : [],
    pageText: async (_dealId, _docId, loc) => grid[cellPlace(loc)?.row ?? -1]?.[0] ?? null,
  });
  await deal(repo);
  const answer = val(await ai.answer(ask('Find the model.')));
  expect(answer.sources.map(({ loc }) => loc)).toEqual(['Inputs!A5']);
  expect(new Set(reads)).toEqual(new Set([new TextDecoder().decode(firstPage.bytes)]));
});

it('accepts a citation to a sheet shown only in the outline of a first-page workbook read', async () => {
  const workbook = await firstWorkbookPage();
  expect(workbook.text).toContain('Enterprise value $12m');
  expect(workbook.text).not.toContain('Sheet "Summary"');
  expect(projectedCellWasShown({ workbook } as Sent, 'Summary!A1')).toBe(true);
});

it('keeps cells from an earlier read citable after a later ranged read', () => {
  const selected = { dealId: 'deal', rec: { docId: 'd0', name: 'Model.xlsx', pages: 1 } as DocRecord };
  const kit = { records: () => [selected.rec], where: (rec: { name: string }) => rec.name } as unknown as AgentKit;
  const run = new AgentRun(kit, { deals: ['deal'] } as never, { steps: [] } as never,
    { width: 8, searchPage: 25, chars: 375_000, limit: 750_000 });
  const page = (first: number, last: number): WorkbookPage => ({
    text: '', remaining: [], partial: true,
    shown: [{ sheet: 'Inputs', rows: { first, last }, columns: { first: 1, last: 1 } }],
  });
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, page(1, 2000)]]));
  run.confirmRead(run.whole);
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, page(2001, 2001)]]));
  expect(projectedCellWasShown(run.opened[0], 'Inputs!A2001')).toBe(false);
  run.confirmRead(run.whole);
  const sent = run.opened[0];
  expect(projectedCellWasShown(sent, 'Inputs!A5')).toBe(true);
  expect(projectedCellWasShown(sent, 'Inputs!A2001')).toBe(true);
  expect(projectedCellWasShown(sent, 'Inputs!A2002')).toBe(false);
});

it.each([true, false])('keeps whole coverage after a narrower read (known dimensions %s)', (known) => {
  const selected = { dealId: 'deal', rec: { docId: 'd0', name: 'Model.xlsx', pages: 1 } as DocRecord };
  const kit = { records: () => [selected.rec], where: (rec: { name: string }) => rec.name } as unknown as AgentKit;
  const run = new AgentRun(kit, { deals: ['deal'] } as never, { steps: [] } as never,
    { width: 8, searchPage: 25, chars: 375_000, limit: 750_000 });
  const sheets = [{ name: 'Inputs', grid: [['Rate'], ['Fixed']] }];
  const whole = val(pageWorkbook({ sheets, comments: [] }, 2));
  if (!known) delete whole.shown;
  const narrow: WorkbookPage = {
    text: '', remaining: [], partial: true,
    shown: [{ sheet: 'Inputs', rows: { first: 2, last: 2 }, columns: { first: 1, last: 1 } }],
  };
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, whole]]));
  run.confirmRead(run.whole);
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, narrow]]));
  run.confirmRead(run.whole);
  expect(projectedCellWasShown(run.opened[0], 'Inputs!A1')).toBe(true);
  expect(projectedCellWasShown(run.opened[0], 'Inputs!A999')).toBe(!known);
});

it.each([2, 3])('restores workbook citation bounds after a read limited to %i cells', (limit) => {
  const selected = { dealId: 'deal', rec: { docId: 'd0', name: 'Model.xlsx' } as DocRecord };
  const kit = {
    records: () => [selected.rec], where: (rec: DocRecord) => rec.name, talk: () => {},
  } as unknown as AgentKit;
  const start = (thread: ModelThread) => new AgentRun(kit, { deals: ['deal'], model: 'standard', thread } as never,
    { steps: [] } as never, { width: 8, searchPage: 25, chars: 1000, limit: 2000 });
  const run = start({ id: 'context', model: 'standard', tokens: 0, opened: [] });
  const sheets = [{ name: 'Inputs', grid: [['Rate'], ['Fixed'], ['Variable']] }];
  const page = val(pageWorkbook({ sheets, comments: [] }, limit));
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, page]]));
  run.confirmRead(run.whole);
  expect(projectedCellWasShown(run.opened[0], 'Inputs!A3')).toBe(limit === 3);

  const thread = new KeptConversation(run, () => 1000).thread();
  const logged = JSON.parse(JSON.stringify(thread));
  const carried = carriedThread([{ role: 'ai', state: 'done', thread: logged }]);
  expect(carried).toBeDefined();
  const restored = start(carried!);
  expect(projectedCellWasShown(restored.opened[0], 'Inputs!A999')).toBe(false);
  expect(projectedCellWasShown(restored.opened[0], 'Missing!A2')).toBe(false);
  expect(projectedCellWasShown(restored.opened[0], 'Inputs!A3')).toBe(limit === 3);
  expect(projectedCellWasShown(restored.opened[0], 'Inputs!A2')).toBe(true);
  restored.readDocs([selected], 8);
  expect(restored.whole[0].workbook).toBeUndefined();
});

it('declines to carry a shared thread with invalid workbook ranges', () => {
  const thread = JSON.parse(JSON.stringify({
    id: 'context', model: 'standard', tokens: 0,
    opened: [{ dealId: 'deal', docId: 'd0', listed: true, shown: 'invalid' }],
  }));
  expect(carriedThread([{ role: 'ai', state: 'done', thread }])).toBeUndefined();
});

it.each(['failed', 'filtered'])('keeps cells from a %s workbook reread uncitable', async (outcome) => {
  const selected = { dealId: 'deal', rec: doc(1, 'Model.xlsx') };
  const kit = { records: () => [selected.rec], where: (rec: DocRecord) => rec.name } as unknown as AgentKit;
  const run = new AgentRun(kit, { deals: ['deal'] } as never, { steps: [] } as never,
    { width: 8, searchPage: 25, chars: 1000, limit: 2000 });
  const first = await firstWorkbookPage();
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, first]]));
  run.confirmRead(run.whole);
  const late = { ...first, shown: first.remaining };
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, late]]));
  if (outcome === 'failed') run.discardPendingReads();
  else run.confirmRead(run.whole, {
    sources: [], listing: '', parts: [], missing: new Map([[`deal/${selected.rec.docId}`, 'Not available']]),
  });
  expect(projectedCellWasShown(run.opened[0], 'Inputs!A2000')).toBe(true);
  expect(projectedCellWasShown(run.opened[0], 'Inputs!A2001')).toBe(false);
});

it('requires explicit coverage to cite a workbook cell', () => {
  const sent = { dealId: 'deal', rec: doc(1, 'Model.xlsx') };
  expect(projectedCellWasShown(sent, 'Inputs!A1')).toBe(false);
  const workbook = { text: '', remaining: [], partial: false };
  expect(projectedCellWasShown({ ...sent, workbook }, 'Inputs!A1')).toBe(false);
});

it('excludes empty tabs and native formatting outside the outline from a ranged read', async () => {
  const sheets = [{ name: 'Rates', grid: [['Rate'], ['Fixed']] }, { name: 'Empty', grid: [['']] }];
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const bytes = modelWorkbookFixture([{ name: 'Rates', grid: [['Rate'], ['Fixed'], ['', 'Native']] }]);
  const file = { name: 'Model.xlsx', bytes };
  const options = { sheet: 'Rates', rows: { first: 1, last: 3 }, columns: { first: 1, last: 2 } };
  const page = val(await directWorkbookReader(convert)(file, options));
  const sent = { workbook: page } as Sent;
  expect(projectedCellWasShown(sent, 'Rates!A2')).toBe(true);
  expect.soft(projectedCellWasShown(sent, 'Empty!A1')).toBe(false);
  expect.soft(projectedCellWasShown(sent, 'Rates!A3')).toBe(false);
  expect.soft(projectedCellWasShown(sent, 'Rates!B2')).toBe(false);
});

it.each([1, 2])('keeps whole-sheet bounds after an earlier read with a cell limit of %i', (limit) => {
  const sheets = [{ name: 'Inputs', grid: [['Rate'], ['Fixed']] }];
  const workbook = val(pageWorkbook({ sheets, comments: [] }, 2));
  const sent = { dealId: 'deal', rec: doc(1, 'Model.xlsx'), workbook };
  const earlier = { ...sent, workbook: val(pageWorkbook({ sheets, comments: [] }, limit)) };
  const repeated = withRangeCoverage(sent, [earlier]);
  expect(projectedCellWasShown(repeated, 'Inputs!A1')).toBe(true);
  expect(projectedCellWasShown(repeated, 'Inputs!A2')).toBe(true);
  expect(projectedCellWasShown(repeated, 'Inputs!A999')).toBe(false);
});

it('preserves known sheet sizes when a later upload has no sizes', () => {
  const sheets = [{ name: 'Inputs', grid: [['Rate'], ['Fixed']] }];
  const sent = { dealId: 'deal', rec: doc(1, 'Model.xlsx'), workbook: val(pageWorkbook({ sheets, comments: [] }, 2)) };
  const next = withRangeCoverage({ ...sent, workbook: wholeWorkbookPage() }, [sent]);
  expect(projectedCellWasShown(next, 'Missing!A1')).toBe(false);
  expect(projectedCellWasShown(next, 'Inputs!A2')).toBe(true);
});
