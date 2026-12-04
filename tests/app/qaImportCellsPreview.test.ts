import { expect, it } from 'vitest';
import { previewImport } from '../../src/app/transfer';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { deal, make, sheet } from './importKit';

const headers = 'Number,Question,Priority,Status,Submitted by';
const question = (n: number) => `Confirm covenant headroom for facility ${n}.`;

it('the preview lists the cells an import would keep, for every question it updates', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const seed = sheet(headers, Array.from({ length: 2000 }, (_, i) => {
    return [String(i + 1), question(i + 1), '', '', 'Lender'];
  }));
  const seeded = await store.dispatch(ImportQuestions, { dealId, mode: 'merge', rows: seed });
  expect(seeded.ok).toBe(true);

  const rows = sheet(headers, Array.from({ length: 1000 }, (_, i) => [
    i < 120 ? `Q${i + 1}` : String(i + 1), question(i + 1), i < 120 ? 'Urgent' : '', i < 120 ? 'Pending' : '', 'Lender',
  ]));
  const preview = previewImport(store, dealId, 'merge', rows);
  expect(preview.ok).toBe(true);
  if (!preview.ok) return;

  const kept = preview.value.changes.filter((change) => change.field === 'Other log cells');
  expect(kept).toHaveLength(120);
  const first = { n: 1, field: 'Other log cells', from: '', to: 'number: Q1 · priority: Urgent · status: Pending' };
  expect(kept[0]).toEqual(first);
  expect(preview.value.updated).toBe(120);
});
