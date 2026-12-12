// @vitest-environment node
import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { tableFrom, type Sheet } from '../../src/domain/sheets';
import { emptyDeal, make } from './dealKit';

// A log on its second sheet whose headings the app's own rules do not know, as the spreadsheet reader gives it.
const SHEETS: Sheet[] = [
  { name: 'Cover', grid: [['Project Proseware'], ['Confidential']] },
  { name: 'Log', grid: [[], ['', 'Queries'], [], [], ['', 'Ref', 'Lender query', 'Sponsor reply'],
    ['', 'A1', 'Is the EPC wrap fixed price?', 'Yes']] },
];

it.each(['Log', 'LOG'])('a hosted preview accepts a layout proposal for tab %s', async (sheet) => {
  const read = async (_bytes: Uint8Array, _name: string, options?: { sheet?: string; headerRow?: number }) => {
    const table = tableFrom(SHEETS, options);
    return table ? ok(table) : { ok: false as const, error: { kind: 'invalid' as const, message: 'No rows' } };
  };
  const layout = async () => ok({
    sheet, headerRow: 5, fields: { n: 'Ref', text: 'Lender query', response: 'Sponsor reply' },
  });
  const made = make({ read, ai: { layout } });
  const dealId = await emptyDeal(made);
  const peer = createCatalogSession(made.store);
  const staged = { name: 'odd.xlsx', arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 3, 4]).buffer };
  try {
    const preview = await peer.dispatch(
      { name: 'PreviewQaImport', input: { dealId }, fileGrant: 'staged' }, () => ok(staged),
    );
    expect(preview).toMatchObject({ ok: true, value: { kind: 'action', data: {
      file: 'odd.xlsx', sheets: ['Cover', 'Log'], proposedByAi: true, total: 1,
    } } });
  } finally {
    peer.dispose();
    await made.store.quiesce();
  }
});
