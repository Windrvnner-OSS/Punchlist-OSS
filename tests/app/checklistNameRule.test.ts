import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { listName } from '../../src/app/checklistView';
import { listTarget } from '../../src/app/checklistReview';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { BringInList } from '../../src/app/commands/checklist';
import { firmOf, Item, LAYER_NAMES, LAYERS, listId } from '../../src/domain/checklist';
import { resultValue } from '../../src/domain/result';
import { recoveryApp } from './recoveryKit';

it('keeps two lists when their names differ by more than case and accents', async () => {
  const app = recoveryApp();
  try {
    await app.store.boot();
    const layer = 'sector';
    const id = listId(layer, 'Øresund');
    const another = listId(layer, 'Oresund');
    const original = { layer, name: 'Øresund', items: [{ text: 'First request' }], file: '', fileDate: '' } as const;
    expect((await app.store.dispatch(BringInList, { list: { ...original, items: [...original.items] } })).ok)
      .toBe(true);
    const state = app.store.get();
    const target = listTarget(state, firmOf(state.firmList), layer, 'Oresund');
    expect(target.id).toBe(another);
    expect(target.revision).toBeNull();
    const list = { ...original, name: 'Oresund', items: [{ text: 'Second request' }] };
    expect((await app.store.dispatch(BringInList, { list, reviewed: { destination: target.revision } })).ok)
      .toBe(true);
    const { firmList } = app.store.get();
    expect(Object.keys(firmList)).toEqual([id, another]);
    expect(firmList[id]).toMatchObject({ name: original.name, items: original.items });
    expect(firmList[another]).toMatchObject({ name: list.name, items: list.items });
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});

it('writes a capitalization-only re-import to the same list', async ({ onTestFinished }) => {
  const app = recoveryApp();
  try {
    const { store } = app;
    await store.boot();
    const layer = 'sector' as const;
    const list = {
      layer, name: 'Cafe', items: [{ text: 'First request' }], file: 'Sector.xlsx', fileDate: '2026-01-01',
    };
    resultValue(await store.dispatch(BringInList, { list }));
    const id = listId(layer, list.name);
    const revision = store.get().firmList[id].rev;
    const session = createCatalogSession(store);
    onTestFinished(() => session.dispose());
    expect(await session.dispatch({
      name: 'BringInList',
      input: { list: { ...list, name: 'CAFE' }, reviewed: { destination: revision } },
    })).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
    const { firmList } = store.get();
    expect(Object.keys(firmList)).toEqual([id]);
    expect(firmList[id].name).toBe('CAFE');
    expect(firmList[id].rev).not.toBe(revision);
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});

it('swaps lists when inner spacing changes and saves a subsequent accent edit', async () => {
  const app = recoveryApp();
  try {
    const { store } = app;
    await store.boot();
    const layer = 'technology' as const;
    const first = 'Wind Power';
    const second = 'Wind  Power';
    for (const name of [first, second]) {
      const list = { layer, name, items: [{ text: name === first ? 'Original item' : 'Replacement item' }] };
      resultValue(await store.dispatch(BringInList, { list }));
    }
    const created = resultValue(await store.dispatch(CreateDeal, { name: 'Test', technology: first, folders: [] }));
    await store.settled(created.opId);
    const [dealId] = Object.keys(store.get().deals);
    await store.loadDeal(dealId, { gaps: false });
    resultValue(await store.dispatch(EditDeal, { dealId, technology: second, swap: true }));
    resultValue(await store.dispatch(EditDeal, { dealId, technology: 'Wínd  Power', swap: true }));
    expect(store.get().deals[dealId].technology).toBe('Wínd  Power');
    const active = Object.values(store.get().items).filter((item) => item.dealId === dealId && !item.off);
    expect(active.map((item) => item.text)).toEqual(['Replacement item']);
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});

it.each(LAYERS.filter((layer) => layer !== 'broad'))('uses the domain label when editing %s', async (layer) => {
  const app = recoveryApp();
  const original = LAYER_NAMES[layer].one;
  const label = 'Layer label from metadata';
  try {
    const { store } = app;
    await store.boot();
    const created = resultValue(await store.dispatch(CreateDeal, { name: 'Test', folders: [] }));
    await store.settled(created.opId);
    const [dealId] = Object.keys(store.get().deals);
    LAYER_NAMES[layer].one = label;
    resultValue(await store.dispatch(EditDeal, { dealId, [layer]: 'Selected list' }));
    expect(store.get().ui.toasts.at(-1)?.text).toBe(`${label} set to Selected list`);
    resultValue(await store.dispatch(EditDeal, { dealId, [layer]: '' }));
    expect(store.get().ui.toasts.at(-1)?.text).toBe(`${label} cleared`);
  } finally {
    LAYER_NAMES[layer].one = original;
    app.store.closing();
    await app.repo.close();
  }
});

it('uses the domain label when grouping general checklist items', () => {
  const item = Item.parse({
    id: 'i_000000000000000000000001',
    dealId: 'd_00000000000000000000000000',
    rev: 0,
    createdAt: '',
    updatedAt: '',
    text: 'First request',
    from: [{ layer: 'broad' }],
  });
  const original = LAYER_NAMES.broad.one;
  try {
    const label = 'Layer label from metadata';
    LAYER_NAMES.broad.one = label;
    expect(listName(item)).toBe(label);
  } finally {
    LAYER_NAMES.broad.one = original;
  }
});
