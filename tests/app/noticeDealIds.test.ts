// @vitest-environment node
// A notice that names a deal carries the deal's id, so a long name is shortened by id wherever a notice names one.
import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { make } from './importKit';

const LONG = 'Project Northwind Capital Holdings Renewable Infrastructure Fund';
const lastToast = (store: ReturnType<typeof make>['store']) => store.get().ui.toasts.at(-1)!;

it('says the created deal by its id', async () => {
  const { store } = make();
  await store.boot();
  expectOk(await store.dispatch(CreateDeal, { name: LONG, folders: [] }));
  const id = Object.keys(store.get().deals)[0];
  expect(lastToast(store)).toMatchObject({ text: `${LONG} created`, dealIds: [id] });
});

it('says a deal added to or taken off the person’s list by its id', async () => {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: LONG, folders: [] });
  const id = Object.keys(store.get().deals)[0];
  expectOk(await store.dispatch(SetDealMember, { dealId: id, on: false }));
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
  expect(lastToast(store)).toMatchObject({ text: `${LONG} is already in your deals (${id})`, dealIds: [id] });
});
