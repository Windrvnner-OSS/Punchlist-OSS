// @vitest-environment node
// A column headed only "Date" does not say whose date it is: the model settles it from the sheet, the person's own
// column choice always wins, and what the model leaves out stays unplaced.
import { describe, expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok } from '../../src/domain/result';
import { tableFrom, type Sheet } from '../../src/domain/sheets';
import type { Store } from '../../src/app/store';
import { logOf } from '../../src/app/qaLog';
import { emptyDeal, make } from './dealKit';
import { files, PATH } from './qaLogFixture';

const QUESTIONS = 2000;
const SHEETS: Sheet[] = [{ name: 'Log', grid: [
  ['No.', 'Question', 'Date', 'Answer'],
  ...Array.from({ length: QUESTIONS }, (_, i) =>
    [`Q${i + 1}`, `Is item ${i + 1} insured?`, `2026-03-${String((i % 28) + 1).padStart(2, '0')}`, '']),
] }];

type Layout = NonNullable<Store['services']['ai']['layout']>;

async function preview(layout: Layout, input: Record<string, unknown> = {}, previewTab = 'Log') {
  const read = async (_bytes: Uint8Array, _name: string, options?: { sheet?: string; headerRow?: number }) => {
    const table = tableFrom(SHEETS, options);
    if (!table) return fail({ kind: 'invalid' as const, message: 'No rows' });
    return ok({ ...table, previews: table.previews.map((sheet) => ({ ...sheet, name: previewTab })) });
  };
  const made = make({ read, ai: { layout } });
  const dealId = await emptyDeal(made);
  const peer = createCatalogSession(made.store);
  const staged = { name: 'log.xlsx', arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 3, 4]).buffer };
  try {
    return await peer.dispatch(
      { name: 'PreviewQaImport', input: { dealId, ...input }, fileGrant: 'staged' }, () => ok(staged),
    );
  } finally {
    peer.dispose();
    await made.store.quiesce();
  }
}

describe('a Q&A log with a column headed only "Date"', () => {
  it('takes the date the model names from the sheet, and shows it as the model\'s proposal', async () => {
    let shown: { rows: string[][]; fields: string[] } | undefined;
    const layout: Layout = async (asked) => {
      shown = { rows: asked.sheets[0].rows, fields: asked.fields };
      return ok({ sheet: 'Log', headerRow: 1, fields: { received: 'Date' } });
    };
    const result = await preview(layout);
    expect(shown?.rows).toHaveLength(QUESTIONS + 1);
    expect(shown?.fields).toEqual(['received', 'responded']);
    expect(result).toMatchObject({ ok: true, value: { data: { proposedByAi: true, total: QUESTIONS } } });
    const first = (result as any).value.data.items[0];
    expect(first).toMatchObject({ input: { received: '2026-03-01', responded: '' } });
  });

  it('takes a date proposal when the model changes only the tab casing', async () => {
    const result = await preview(async () => ok({ sheet: 'LOG', headerRow: 1, fields: { received: 'Date' } }));
    expect(result).toMatchObject({ ok: true, value: { data: {
      proposedByAi: true,
      total: QUESTIONS,
      items: expect.arrayContaining([expect.objectContaining({
        input: expect.objectContaining({ received: '2026-03-01' }),
      })]),
    } } });
  });

  it('shows the date model a preview whose tab casing differs', async () => {
    const result = await preview(async ({ sheets }) => {
      expect(sheets.map(({ name }) => name)).toEqual(['LOG']);
      return ok({ sheet: 'Log', headerRow: 1, fields: { received: 'Date' } });
    }, {}, 'LOG');
    expect(result).toMatchObject({ ok: true, value: { data: { proposedByAi: true } } });
  });

  it('leaves the date unplaced when the model names none, and still previews every question', async () => {
    const result = await preview(async () => ok({ sheet: 'Log', headerRow: 1, fields: {} }));
    expect(result).toMatchObject({ ok: true, value: { data: { total: QUESTIONS } } });
    expect((result as any).value.data.proposedByAi).toBeFalsy();
    expect((result as any).value.data.items[0].input).toMatchObject({ received: '', responded: '' });
  });

  it('takes the person\'s own column choice and never asks the model', async () => {
    let asked = 0;
    const layout: Layout = async () => { asked++; return ok({ sheet: 'Log', headerRow: 1, fields: {} }); };
    const result = await preview(layout, { mapping: { responded: 2 } });
    expect(asked).toBe(0);
    expect((result as any).value.data.items[0].input).toMatchObject({ received: '', responded: '2026-03-01' });
  });

  it('goes on without the date, keeping the service\'s own error as unread, when the model fails', async () => {
    const failing: Layout = async () => fail({
      kind: 'failed', message: 'Could not place the date', cause: 'provider says: overloaded',
    });
    const rows = await preview(failing);
    expect(rows).toMatchObject({ ok: true, value: { data: { total: QUESTIONS } } });
    expect((rows as any).value.data.items[0].input).toMatchObject({ received: '', responded: '' });
    const unread = await preview(failing, { list: 'unread' });
    expect((unread as any).value.data.items).toContain(
      'Column "Date" was not placed: Could not place the date (provider says: overloaded)',
    );
  });

  it('ignores an answer about another table of the sheet', async () => {
    const result = await preview(async () => ok({ sheet: 'Log', headerRow: 7, fields: { received: 'Date' } }));
    expect((result as any).value.data.items[0].input).toMatchObject({ received: '', responded: '' });
  });

  it('is settled the same way when the file is kept as the deal\'s log', async () => {
    const read = async (_bytes: Uint8Array, _name: string, options?: { sheet?: string; headerRow?: number }) =>
      ok(tableFrom(SHEETS, options)!);
    const layout: Layout = async () => ok({ sheet: 'Log', headerRow: 1, fields: { received: 'Date' } });
    const made = make({ read, ai: { layout } });
    const dealId = await emptyDeal(made);
    made.store.services.qaLogs = files().f;
    const peer = createCatalogSession(made.store);
    const staged = { name: 'log.xlsx', arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 3, 4]).buffer };
    try {
      const kept = await peer.dispatch(
        { name: 'KeepImportedLog', input: { dealId, path: PATH }, fileGrant: 'staged' }, () => ok(staged),
      );
      expect(kept).toMatchObject({ ok: true });
      expect(logOf(made.store, dealId)?.mapping).toMatchObject({ received: 2, responded: null });
    } finally {
      peer.dispose();
      await made.store.quiesce();
    }
  });

  it('places no date when the model names the one heading for both fields', async () => {
    const fields = { received: 'Date', responded: 'Date' };
    const both: Layout = async () => ok({ sheet: 'Log', headerRow: 1, fields });
    const result = await preview(both);
    const input = (result as any).value.data.items[0].input;
    expect(input).toMatchObject({ received: '', responded: '' });
  });
});

describe('a Date column the model has nothing to settle', () => {
  const withColumns = (columns: string[]) => {
    SHEETS[0].grid = SHEETS[0].grid.map((row, i) => (i === 0 ? columns : row.slice(0, columns.length)));
  };
  const original = SHEETS[0].grid;
  it('is not asked about when both date fields already have a column', async () => {
    withColumns(['No.', 'Question', 'Received', 'Date responded', 'Date']);
    let asked = 0;
    const result = await preview(async () => { asked++; return ok({ sheet: 'Log', headerRow: 1, fields: {} }); });
    SHEETS[0].grid = original;
    expect(asked).toBe(0);
    expect(result).toMatchObject({ ok: true });
  });

  it('is not asked about when two columns are headed Date: none is placed, and mapping names one', async () => {
    withColumns(['No.', 'Question', 'Date', 'Date']);
    let asked = 0;
    const result = await preview(async () => { asked++; return ok({ sheet: 'Log', headerRow: 1, fields: {} }); });
    SHEETS[0].grid = original;
    expect(asked).toBe(0);
    expect(result).toMatchObject({ ok: true });
    expect((result as any).value.data.items[0].input).toMatchObject({ received: '', responded: '' });
  });
});
