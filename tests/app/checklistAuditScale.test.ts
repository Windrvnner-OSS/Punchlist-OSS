// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { AddDealItems, BringInList } from '../../src/app/commands/checklist';
import { CreateDeal } from '../../src/app/commands/deals';
import { Item, itemId, type ListRecord } from '../../src/domain/checklist';
import { resultValue } from '../../src/domain/result';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('records each added checklist item in the audit without rescanning the other writes', async () => {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const texts = portfolioQuestions();
  const input = AddDealItems.input.parse({ dealId, items: texts.map((text) => ({
    text, from: [{ layer: 'deal', value: '' }],
  })) });
  const parse = Item.parse.bind(Item);
  let reads = 0;
  const observeIds = vi.spyOn(Item, 'parse').mockImplementation((value) => {
    const record = parse(value);
    const id = record.id;
    return Object.defineProperty(record, 'id', { get: () => {
      reads++;
      return id;
    } });
  });
  try {
    const plan = resultValue(AddDealItems.plan(app.store.get(), input, app.store['planContext']('audit-scale')));
    const expected = texts.map((text) => ({ kind: 'created', recordId: itemId(dealId, text), dealId, text }));
    expect(plan.audit).toEqual(expected);
    expect(reads).toBeLessThanOrEqual(texts.length);
  } finally {
    observeIds.mockRestore();
  }
});

it('does not copy the loaded checklist when opening a deal with no items', async () => {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const items = portfolioQuestions().map((text) => ({ text, from: [{ layer: 'deal' as const, value: '' }] }));
  resultValue(await app.store.dispatch(AddDealItems, { dealId, items }, { quiet: true }));
  const existing = app.store.get().items;
  expect(Object.keys(existing)).toHaveLength(2376);

  resultValue(await app.store.dispatch(CreateDeal, { name: 'New deal without a checklist', folders: [] }));
  const other = Object.keys(app.store.get().deals).find((id) => id !== dealId)!;
  await app.store.loadDeal(other, { gaps: false });
  expect(app.store.get().dealLoad[other]).toBe('loaded');
  expect(app.store.get().items).toBe(existing);
});

it('plans a checklist replacement without enumerating 2,000 other checklist names', async () => {
  const app = recoveryApp();
  const ctx = app.store['planContext']('list-lookup-scale');
  const items = [{ text: 'Insurance is in place' }];
  const lists = portfolioQuestions().slice(0, 2000).map((name) =>
    resultValue(BringInList.plan(app.store.get(), {
      list: { layer: 'sector', name, items, file: '', fileDate: '' },
    }, ctx)).upserts[0].record as ListRecord);
  expect(lists).toHaveLength(2000);
  const held = lists.at(-1)!;
  let scans = 0;
  const firmList = new Proxy(Object.fromEntries(lists.map((record) => [record.id, record])), {
    ownKeys(target) {
      scans++;
      return Reflect.ownKeys(target);
    },
  });
  const state = { ...app.store.get(), firmList };
  const input = { list: { layer: held.layer, name: held.name.toUpperCase(), items, file: '', fileDate: '' } };
  expect(BringInList.targets(state, input)).toEqual([held.id]);
  const plan = resultValue(BringInList.plan(state, input, ctx));
  expect(plan.upserts[0].record).toMatchObject({ id: held.id, name: input.list.name });
  expect(plan.inverse).toMatchObject({ input: { list: held } });
  expect(scans).toBe(0);
});
