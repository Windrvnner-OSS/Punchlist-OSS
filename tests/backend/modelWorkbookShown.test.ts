import { expect, it } from 'vitest';
import { directWorkbookReader } from '../../src/backend/modelDocuments';
import { projectedCellWasShown } from '../../src/backend/workbookReads';
import { AgentRun } from '../../src/backend/agentRun';
import type { AgentKit, Sent } from '../../src/backend/agentKit';
import type { DocRecord } from '../../src/backend/documents';
import type { WorkbookPage } from '../../src/backend/modelWorkbook';
import type { Sheet } from '../../src/domain/sheets';
import { expectOk } from '../expectOk';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

// #2248: a paged read names the rectangle it showed, so a cell past the page cannot be cited.
it('rejects a citation to a row past the first page of a paged workbook', async () => {
  const grid = Array.from({ length: 2001 }, (_, index) => [`Row ${index + 1}`]);
  const sheets: Sheet[] = [{ name: 'Inputs', grid, comments: [] } as unknown as Sheet];
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const read = directWorkbookReader(convert);
  const page = await read({ name: 'Model.xlsx', bytes: modelWorkbookFixture(sheets) } as never);
  expectOk(page);
  const sent = { workbook: page.value } as unknown as Sent;
  expect(projectedCellWasShown(sent, 'Inputs!A2000')).toBe(true);
  expect(projectedCellWasShown(sent, 'Inputs!A2001')).toBe(false);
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
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, page(2001, 2001)]]));
  const sent = run.opened[0] ?? run.whole[0];
  expect(projectedCellWasShown(sent, 'Inputs!A5')).toBe(true);
  expect(projectedCellWasShown(sent, 'Inputs!A2001')).toBe(true);
  expect(projectedCellWasShown(sent, 'Inputs!A2002')).toBe(false);
});

it('keeps every cell citable after a whole read is followed by a narrower range', () => {
  const selected = { dealId: 'deal', rec: { docId: 'd0', name: 'Model.xlsx', pages: 1 } as DocRecord };
  const kit = { records: () => [selected.rec], where: (rec: { name: string }) => rec.name } as unknown as AgentKit;
  const run = new AgentRun(kit, { deals: ['deal'] } as never, { steps: [] } as never,
    { width: 8, searchPage: 25, chars: 375_000, limit: 750_000 });
  const whole: WorkbookPage = { text: '', remaining: [], partial: false };
  const narrow: WorkbookPage = {
    text: '', remaining: [], partial: true,
    shown: [{ sheet: 'Inputs', rows: { first: 2, last: 2 }, columns: { first: 1, last: 1 } }],
  };
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, whole]]));
  run.attachReadBatch([selected], [selected], 8, [], new Map([[selected, narrow]]));
  expect(projectedCellWasShown(run.whole[0], 'Inputs!A1')).toBe(true);
});
