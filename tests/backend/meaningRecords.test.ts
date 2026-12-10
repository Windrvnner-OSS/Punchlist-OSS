import { expect, it } from 'vitest';
import { meaningRecords } from '../../src/backend/meaningRecords';
import type { MeaningSearch } from '../../src/backend/meaningSearch';

it('keeps the ranking failure as the cause when records cannot be ranked', async () => {
  const refusal = { kind: 'failed', message: 'Could not rank records', cause: 'Encoder: model refused input' } as const;
  const search: MeaningSearch = {
    needs: async () => false,
    put: async () => undefined,
    cover: async () => undefined,
    rank: async () => ({ result: { ok: false, error: refusal }, status: null }),
    endIngestion: async () => undefined,
    close: async () => undefined,
  };
  const ranked = meaningRecords(search)('d1', 'qa', 'insurance', [{ id: 'q1', text: 'Insurance coverage' }]);
  await expect(ranked).rejects.toMatchObject({ cause: refusal });
});
