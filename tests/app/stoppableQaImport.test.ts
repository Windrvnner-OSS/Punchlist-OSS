// @vitest-environment node
// #2009: a Q&A import asks the model for the file's layout while it prepares its confirmation, so a stop must end that
// call: the preview and the hosted apply both run under their request's stop.
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { tableFrom, type Sheet } from '../../src/domain/sheets';
import { emptyDeal, make } from './dealKit';
import { hungModel, inRequest } from './stopStandIn';

// A log whose headings the app's own rules do not know, so the model is asked for the layout
const SHEETS: Sheet[] = [
  {
    name: 'Log',
    grid: [[], ['', 'Ref', 'Lender query', 'Sponsor reply'], ['', 'A1', 'Is the EPC wrap fixed price?', 'Yes']],
  },
];
const staged = { name: 'odd.xlsx', arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 3, 4]).buffer };

async function logDeal() {
  const read = async (_bytes: Uint8Array, _name: string, options?: { sheet?: string; headerRow?: number }) => {
    const table = tableFrom(SHEETS, options);
    const none = { ok: false as const, error: { kind: 'invalid' as const, message: 'No rows' } };
    return table ? ok(table) : none;
  };
  const made = make({ read });
  const dealId = await emptyDeal(made);
  const hung = hungModel();
  made.store.services.ai.layout = hung.call as never;
  return { ...made, dealId, hung, peer: createCatalogSession(made.store) };
}

it('ends the layout call of a hosted apply still preparing its confirmation when the caller stops', async () => {
  const { store, dealId, hung, peer } = await logDeal();
  const caller = new AbortController();
  const request = { name: 'ApplyQaImport', input: { dealId }, fileGrant: 'staged' } as const;
  const stopped = inRequest(caller, () => peer.dispatch(request, () => ok(staged)));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect(await stopped).toMatchObject({ ok: false, error: { message: 'The connection closed' } });
  expect(Object.keys(store.get().questions)).toHaveLength(0);
  peer.dispose();
});

it('ends the layout call of a Q&A preview when the caller stops, and a second preview works', async () => {
  const { store, dealId, hung, peer } = await logDeal();
  const request = { name: 'PreviewQaImport', input: { dealId }, fileGrant: 'staged' } as const;
  const caller = new AbortController();
  const stopped = inRequest(caller, () => peer.dispatch(request, () => ok(staged)));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect((await stopped).ok).toBe(false);
  const proposal = { sheet: 'Log', headerRow: 1, fields: { text: 'Lender query' } };
  store.services.ai.layout = (async () => ok(proposal)) as never;
  expectOk(await peer.dispatch(request, () => ok(staged)));
  peer.dispose();
});
