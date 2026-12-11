import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import { PreviewQaImport } from '../../src/app/actions/qaImport';
import { previewImport } from '../../src/app/transfer';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { DeleteQuestion } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { deal, make, sheet } from './importKit';

vi.setConfig(processDeadlines('testTimeout'));

const headers = 'Number,Question,Priority,Status,Submitted by';
const wording = diligenceQuestions();
const question = (number: number) => wording[number - 1];

it('the preview lists the cells an import would keep, for every question it updates', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const seed = sheet(headers, Array.from({ length: 2000 }, (_, i) => {
    return [String(i + 1), question(i + 1), '', '', 'Lender'];
  }));
  const seeded = await store.dispatch(ImportQuestions, { dealId, rows: seed });
  expect(seeded.ok).toBe(true);

  const rows = sheet(headers, Array.from({ length: 1000 }, (_, i) => [
    i < 120 ? `Q${i + 1}` : String(i + 1), question(i + 1), i < 120 ? 'Urgent' : '', i < 120 ? 'Pending' : '', 'Lender',
  ]));
  const preview = previewImport(store, dealId, rows);
  expect(preview.ok).toBe(true);
  if (!preview.ok) return;

  const kept = preview.value.cellChanges ?? [];
  expect(kept).toHaveLength(120);
  const first = {
    n: 1, field: 'Other log cells', from: 'number: 1', to: 'number: Q1 · priority: Urgent · status: Pending',
  };
  expect(kept[0]).toEqual(first);
  expect(preview.value.updated).toBe(120);
  expect(preview.value.changes).toEqual([]);   // the window's overwrite table lists fields only
});

it('shows replacement columns alongside retained mapped cells in the preview', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const [row] = sheet(headers, [['1', question(1), 'Urgent', '', 'Lender']]);
  const columns = [{ heading: 'Date sent', value: '2026-12-01' }, { heading: 'Note', value: 'Previous' }];
  const seeded = await store.dispatch(ImportQuestions, { dealId, rows: [{ ...row, columns }] });
  expect(seeded.ok).toBe(true);
  const next = { ...row, columns: [{ heading: 'Note', value: 'Updated' }] };
  const preview = previewImport(store, dealId, [next]);
  expect(preview.ok && preview.value.cellChanges).toContainEqual({
    n: 1,
    field: 'Other log cells',
    from: 'number: 1 · priority: Urgent · Date sent: 2026-12-01 · Note: Previous',
    to: 'number: 1 · priority: Urgent · Note: Updated',
  });
});

it('shows a replacement when a value contains the preview separator and a heading', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const [row] = sheet(headers, [['1', question(1), '', '', 'Lender']]);
  const columns = [{ heading: 'Note', value: 'Alpha' }, { heading: 'Team', value: 'Credit' }];
  const seeded = await store.dispatch(ImportQuestions, { dealId, rows: [{ ...row, columns }] });
  expect(seeded.ok).toBe(true);
  const next = { ...row, columns: [{ heading: 'Note', value: 'Alpha · Team: Credit' }] };
  const preview = previewImport(store, dealId, [next]);
  expect(preview.ok && preview.value.cellChanges).toContainEqual({
    n: 1,
    field: 'Other log cells',
    from: '"number": "1" · "Note": "Alpha" · "Team": "Credit"',
    to: '"number": "1" · "Note": "Alpha · Team: Credit"',
  });
});

it('lists a retained cell replacement in the changes page of the hosted preview', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const [row] = sheet(headers, [['1', question(1), '', '', 'Lender']]);
  const seeded = await store.dispatch(ImportQuestions, {
    dealId, rows: [{ ...row, columns: [{ heading: 'Note', value: 'Previous' }] }],
  });
  expect(seeded.ok).toBe(true);
  const next = { ...row, columns: [{ heading: 'Note', value: 'Updated' }] };
  const page = await PreviewQaImport.run(store, { dealId, rows: [next], list: 'changes' }, 'hosted');
  expect(page.ok && page.value).toMatchObject({
    updated: 1,
    items: [{ n: 1, field: 'Other log cells', from: 'number: 1 · Note: Previous', to: 'number: 1 · Note: Updated' }],
  });
});

it('lists a retained cell replacement for a restored question on the hosted changes page', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const [row] = sheet(headers, [['1', question(1), '', '', 'Lender']]);
  const seeded = await store.dispatch(ImportQuestions, {
    dealId, rows: [{ ...row, columns: [{ heading: 'Note', value: 'Previous' }] }],
  });
  expect(seeded.ok).toBe(true);
  const [kept] = dealQuestions(store.get(), dealId);
  expect((await store.dispatch(DeleteQuestion, { dealId, questionId: kept.id })).ok).toBe(true);
  const next = { ...row, columns: [{ heading: 'Note', value: 'Updated' }] };
  const page = await PreviewQaImport.run(store, { dealId, rows: [next], list: 'changes' }, 'hosted');
  expect(page.ok && page.value).toMatchObject({
    restored: 1,
    items: [{ n: 1, field: 'Other log cells', from: 'number: 1 · Note: Previous', to: 'number: 1 · Note: Updated' }],
  });
});
