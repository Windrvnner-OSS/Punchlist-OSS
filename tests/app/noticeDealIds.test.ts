// @vitest-environment node
// A notice that names a deal carries the deal's id, so a long name is shortened by id wherever a notice names one.
import { expect, it, vi } from 'vitest';
import { undoFromNotice } from '../../src/app/undoNotice';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { make } from './importKit';

const LONG = 'Project Northwind Capital Holdings Renewable Infrastructure Fund';
const lastToast = (store: ReturnType<typeof make>['store']) => store.get().ui.toasts.at(-1)!;

it('says the created deal by its id', async () => {
  const { store } = make();
  await store.boot();
  expect((await store.dispatch(CreateDeal, { name: LONG, folders: [] })).ok).toBe(true);
  const id = Object.keys(store.get().deals)[0];
  expect(lastToast(store)).toMatchObject({ text: `${LONG} created`, dealIds: [id] });
});

it('says a deal added to or taken off the person’s list by its id', async () => {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: LONG, folders: [] });
  const id = Object.keys(store.get().deals)[0];
  expect((await store.dispatch(SetDealMember, { dealId: id, on: false })).ok).toBe(true);
  expect(lastToast(store)).toMatchObject({ text: `${LONG} removed from your deals`, dealIds: [id] });
});

it('says a refusal that names a deal by its id', async () => {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: LONG, folders: [] });
  const id = Object.keys(store.get().deals)[0];
  (store as unknown as { newer: Set<string> }).newer.add(id);     // last changed by a newer build
  const refused = await store.dispatch(EditDeal, { dealId: id, counterparty: 'Fabrikam' });
  expect(refused.ok).toBe(false);
  const text = `${LONG} was last changed on a newer version of Punchlist. Update this PC to change it.`;
  expect(lastToast(store)).toMatchObject({ text, dealIds: [id] });
});

it('says a refusal from the command’s own plan, which names the deal, by the input’s deal id', async () => {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: LONG, folders: [] });
  const id = Object.keys(store.get().deals)[0];
  expect((await store.dispatch(SetDealMember, { dealId: id, on: true })).ok).toBe(false);   // already in the list
  expect(lastToast(store)).toMatchObject({ text: `${LONG} is already in your deals`, dealIds: [id] });
});

it('keeps the deal ids and cut when an Undo notice comes back, signed out or after a clearing refusal', async () => {
  const toast = vi.fn();
  const refused = { ok: false, error: { kind: 'unreachable', message: 'x' } } as const;
  const catalog: NonNullable<Parameters<typeof undoFromNotice>[2]> = {
    dispatch: async () => refused,
    confirm: async () => refused,
  };
  const store = (signedOut: string | null) => ({
    readOnly: () => signedOut, toast,
  }) as unknown as Parameters<typeof undoFromNotice>[0];
  const notice = {
    id: 1, text: `${LONG} removed from your deals`, glyph: 'done' as const, action: { label: 'Undo', opId: 'op1' },
    dealIds: ['d_1'], cut: LONG,
  };
  await undoFromNotice(store('Signed out'), notice, catalog);
  await undoFromNotice(store(null), notice, catalog);
  const back = toast.mock.calls.filter(([text]) => text === notice.text);
  expect(back).toHaveLength(2);
  for (const call of back) expect(call.slice(5)).toEqual([LONG, ['d_1']]);
});
