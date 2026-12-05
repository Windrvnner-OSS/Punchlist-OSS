import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { listTarget } from '../../src/app/checklistReview';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { BringInList } from '../../src/app/commands/checklist';
import { firmOf, listId } from '../../src/domain/checklist';
import { resultValue } from '../../src/domain/result';
import { recoveryApp } from './recoveryKit';

it('reviews and replaces the same list when the input spelling has a finer ID part', async () => {
  const app = recoveryApp();
  try {
    await app.store.boot();
    const layer = 'sector';
    const id = listId(layer, 'Øresund');
    const original = { layer, name: 'Øresund', items: [{ text: 'First request' }], file: '', fileDate: '' } as const;
    expect((await app.store.dispatch(BringInList, { list: { ...original, items: [...original.items] } })).ok)
      .toBe(true);
    const state = app.store.get();
    const target = listTarget(state, firmOf(state.firmList), layer, 'Oresund');
    expect(target.id).toBe(id);
    expect(target.revision).toBe(state.firmList[id].rev);
    const list = { ...original, name: 'Oresund', items: [{ text: 'Second request' }] };
    expect((await app.store.dispatch(BringInList, { list, reviewed: { destination: target.revision } })).ok)
      .toBe(true);
    expect(Object.keys(app.store.get().firmList)).toEqual([id]);
    expect(app.store.get().firmList[id]).toMatchObject({ name: list.name, items: list.items });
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
    const session = createCatalogSession(store, { kind: 'outside' });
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
