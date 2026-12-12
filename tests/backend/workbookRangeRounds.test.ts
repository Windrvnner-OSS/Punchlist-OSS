import { expect, it } from 'vitest';
import { pageWorkbook } from '../../src/backend/modelWorkbook';
import { workbookRangeRounds } from '../../src/backend/workbookRangeRounds';
import { resultValue } from '../../src/domain/result';
import { doc } from './reviewKit';

const sheets = [{ name: 'Terms', grid: [['Amount'], ['Rate'], ['Term']] }];
const workbook = resultValue(pageWorkbook({ sheets, comments: [] }, 1));
const sent = [{ dealId: 'd1', rec: doc(1, 'Loan.xlsx'), workbook }];
const initial = { sent, reply: {} };

it('names the unread rectangle when an exhaustive read makes no progress', async () => {
  const read = workbookRangeRounds(initial, {
    mustReadEveryRange: true,
    prepare: async () => ({ ok: true, value: workbook }),
    revise: async () => initial,
  });
  await expect(read).rejects.toThrow(/Terms.*"rows":\{"first":2,"last":3\}.*"columns":\{"first":1,"last":1\}/);
});

it('keeps the original error and code when an exhaustive range read fails', async () => {
  const cause = Object.assign(new Error('File unavailable'), { code: 'EIO' });
  const read = workbookRangeRounds(initial, {
    mustReadEveryRange: true,
    prepare: async () => { throw cause; },
    revise: async () => initial,
  });
  await expect(read).rejects.toMatchObject({ cause, code: 'EIO', message: expect.stringContaining('Terms') });
});
