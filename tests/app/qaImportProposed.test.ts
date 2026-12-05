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

it('a hosted preview names every sheet and says the model proposed the layout', async () => {
  const read = async (_bytes: Uint8Array, _name: string, options?: { sheet?: string; headerRow?: number }) => {
    const table = tableFrom(SHEETS, options);
    return table ? ok(table) : { ok: false as const, error: { kind: 'invalid' as const, message: 'No rows' } };
  };
  const made = make({ read });
  const dealId = await emptyDeal(made);
  const peer = createCatalogSession(made.store, { kind: 'outside' });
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
