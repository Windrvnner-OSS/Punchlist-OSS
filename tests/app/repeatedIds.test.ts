// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { AddDealItems, SetItemsOff } from '../../src/app/commands/checklist';
import { CloseSettledQuestions } from '../../src/app/commands/closeSettled';
import { EditDeal } from '../../src/app/commands/deals';
import { SetQuestionsStatus } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { largeDeal, make, operations } from './dealKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

async function bigDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  const ids = dealQuestions(made.store.get(), dealId).slice(0, 300).map(({ id }) => id);
  return { ...made, dealId, ids };
}

const refusal = (n: number) => ({ ok: false, error: { kind: 'rejected', message: `Q${n} is listed twice` } });

const SCALE = { timeout: 60_000 };

it('closing questions refuses a question listed twice and writes nothing', async () => {
  const { store, dealId, ids } = await bigDeal();
  const before = operations(store);
  const questionIds = [...ids.slice(0, 199), ids[0]];
  const result = await store.dispatch(CloseSettledQuestions, { dealId, questionIds }, { quiet: true });
  expect(result).toMatchObject(refusal(1));
  expect(operations(store)).toBe(before);
  expect(dealQuestions(store.get(), dealId).every(({ status }) => status === 'open')).toBe(true);
});

it('setting question statuses refuses a question listed twice and writes nothing', async () => {
  const { store, dealId, ids } = await bigDeal();
  const before = operations(store);
  const set = [...ids, ids[299]].map((questionId) => ({ questionId, status: 'closed' as const }));
  expect(await store.dispatch(SetQuestionsStatus, { dealId, set }, { quiet: true })).toMatchObject(refusal(300));
  expect(operations(store)).toBe(before);
});

it('turning items off refuses an item listed twice and writes nothing', SCALE, async () => {
  const { store, dealId, items } = await dealWithItems();
  const before = operations(store);
  const off = [items[0].id, items[1].id, items[0].id];
  expect(await store.dispatch(SetItemsOff, { dealId, off }, { quiet: true })).toMatchObject({
    ok: false, error: { kind: 'rejected', message: `"${items[0].text}" is listed twice` },
  });
  expect(operations(store)).toBe(before);
});

async function dealWithItems() {
  const { store, dealId } = await bigDeal();
  const wanted = Array.from({ length: 200 }, (_, at) => ({
    text: `Provide lease ${at + 1}`, from: [{ layer: 'broad' as const, value: '' }],
  }));
  expect(await store.dispatch(AddDealItems, { dealId, items: wanted }, { quiet: true })).toMatchObject({ ok: true });
  const items = Object.values(store.get().items).filter((item) => item.dealId === dealId);
  return { store, dealId, items };
}

it('turning an item off and on in one change is refused, naming the item', SCALE, async () => {
  const { store, dealId, items } = await dealWithItems();
  const before = operations(store);
  const input = { dealId, off: [items[3].id], on: [items[3].id] };
  expect(await store.dispatch(SetItemsOff, input, { quiet: true })).toMatchObject({
    ok: false, error: { kind: 'rejected', message: `"${items[3].text}" is listed twice` },
  });
  expect(operations(store)).toBe(before);
});

it.each([
  ['itemsOff repeats an item', (id: string) => ({ itemsOff: [id, id] })],
  ['itemsOn repeats an item', (id: string) => ({ itemsOn: [id, id] })],
  ['an item is in both itemsOff and itemsOn', (id: string) => ({ itemsOff: [id], itemsOn: [id] })],
])('editing a deal refuses a change where %s', SCALE, async (_name, lists) => {
  const { store, dealId, items } = await dealWithItems();
  const before = operations(store);
  expect(await store.dispatch(EditDeal, { dealId, ...lists(items[7].id) }, { quiet: true })).toMatchObject({
    ok: false, error: { kind: 'rejected', message: `"${items[7].text}" is listed twice` },
  });
  expect(operations(store)).toBe(before);
});
