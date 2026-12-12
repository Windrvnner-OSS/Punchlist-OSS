import { expect, it } from 'vitest';
import { fitModelCitations } from '../../src/backend/fitModelCitations';
import { wholeWorkbookPage } from '../../src/backend/modelWorkbook';
import { citeFinding } from '../../src/backend/reportsKit';
import { resultValue } from '../../src/domain/result';
import { memRepo } from '../adapters/memRepo';
import { ask, clock, doc, setup } from './folderReadKit';

const rec = doc('Finance/Model.xlsx');
const cell = (loc: string) => ({ doc: rec.name, docId: rec.docId, loc });

it('fits qualified cells once per tab and keeps the first label and nonblank quote (#2253)', () => {
  const fitAnswer = fitModelCitations({
    records: () => [rec],
    where: (record) => record.rel,
    cleanOf: () => new Map(),
    reportInvalid: (deal, problem) => { throw new Error(`${deal} ${problem}`); },
  });
  const cells = ['Sales$!A1', 'Sales!A1', "'SALES'!$a$1", "'Revenue!2026'!A1", 'A1'];
  const cited = cells.map((cell, index) => ({ doc: rec.docId, cell, quote: index === 2 ? 'Total' : '' }));
  const workbook = wholeWorkbookPage();
  const sent = [{ dealId: 'd1', rec, workbook }];
  const fitted = fitAnswer('A [^1] B [^2] C [^3] D [^4]', cited, sent, { once: true });
  expect(fitted.sources).toEqual([cell(cells[0]), { ...cell(cells[1]), quote: 'Total' }, cell(cells[3])]);
  expect(fitted.text).toBe('A [^1] B [^2] C [^2] D [^3]');
  expect(fitted.unplaced).toEqual([5]);
});

it('adds distinct report tabs and retains each failed quote once per cell (#2253)', async () => {
  const repo = memRepo(clock);
  const id = 'finding';
  const original = cell('Sales!A1');
  const data = { id, dealId: 'd1', sources: [original] };
  resultValue(await repo.transaction({ writes: [{ kind: 'finding', id, data, expectedRev: null }] }));
  const alias = cell("'sales'!$A$1");
  const other = cell('Sales$!A1');
  const failed = { ...alias, quote: 'total', quoteUnconfirmed: true as const };
  const add = [alias, other, failed, { ...failed, ...original }];
  expect(await citeFinding({ repo, clock }, id, add)).toBe(true);
  expect(resultValue(await repo.get('finding', id))).toMatchObject({
    envelope: { data: { sources: [original, other, failed] } },
  });
});

it('lists each unmarked folder passage once per worksheet cell (#2253)', async () => {
  const sources = ['Sales!A1', "'sales'!$A$1", 'Sales$!A1'].map((cell) => ({ doc: rec.docId, cell, quote: 'Total' }));
  const run = setup([rec], (_, turn) => turn === 1 ? { tool: 'folder', folder: 'Finance' } : { text: 'Done.' }, {
    reads: () => ({ text: 'Total [^1]', sources }),
  });
  await run.ai.answer(ask('Review Finance'));
  expect(run.turns[1].prompt).toContain(`Passages at ${rec.docId} Sales$!A1.`);
});
