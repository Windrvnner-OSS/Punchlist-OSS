// @vitest-environment node
import { expect, it } from 'vitest';
import { BringInList, SetItemsOff } from '../../src/app/commands/checklist';
import { EditDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import { actionData, checklistHost, generalId } from './hostedChecklistFixture';
import { ELSEWHERE } from '../adapters/memRepo';
import { failRecoveryWrite, recoveryApp } from './recoveryKit';

type App = Awaited<ReturnType<typeof checklistHost>>;
type Peer = App['peer'];

async function importChecklist(app: App) {
  const { preview } = actionData<{ preview: string }>(await app.preview());
  return actionData<{ undo: { handle: string } }>(await app.apply(preview)).undo.handle;
}

const undo = (peer: Peer, handle: string) => peer.dispatch({ name: 'UndoChecklistImport', input: { handle } });

it('reports every reverted record when undo uses the handles after restart', async () => {
  const app = await checklistHost(2);
  const handles = await importChecklist(app);
  const items = Object.keys(app.store.get().items);
  app.peer.dispose();
  app.store.closing();
  await app.repo.close();
  const restarted = recoveryApp(app.saved);
  await restarted.store.boot();
  const peer = createCatalogSession(restarted.store);
  expect(actionData(await undo(peer, handles))).toEqual({
    reverted: { label: 'Checklist import', records: expect.arrayContaining([generalId, ...items]), count: 7 },
    left: [],
  });
  expect(restarted.store.get().firmList[generalId]).toBeUndefined();
  expect(Object.values(restarted.store.get().items).map((item) => item.off)).toEqual(Array(6).fill(true));
});

it('refuses the whole undo before writing when the list has changed since the import', async () => {
  const app = await checklistHost(2);
  const handles = await importChecklist(app);
  resultValue(await app.changeList());
  const before = app.snapshot();
  expect(await undo(app.peer, handles)).toMatchObject({ ok: false, error: {
    code: 'rejected',
    message: 'Not undone: “Import a checklist” still stands because the list changed since.',
    fix: expect.any(String),
  } });
  expect(app.snapshot()).toEqual(before);
});

it('refuses undo after a list edit from another PC without making a journal entry', async () => {
  const app = await checklistHost(2);
  const handles = await importChecklist(app);
  app.changeListElsewhere();
  const { shared, local } = app.snapshot();
  expect(await undo(app.peer, handles)).toMatchObject({ ok: false, error: {
    code: 'rejected',
    message: 'Not undone: “Import a checklist” still stands because the list changed since.',
  } });
  expect(app.saved.shared.files).toEqual(shared);
  expect(app.saved.local.files).toEqual(local);
  expect(Object.values(app.store.get().items).map((item) => item.off)).toEqual(Array(6).fill(false));
});

it('refuses to undo a concurrent identical list import without naming who made it', async () => {
  const app = await checklistHost(1);
  const handle = await importChecklist(app);
  const list = app.store.get().firmList[generalId];
  expect(app.repo.peer.edit('firmList', generalId, list, ELSEWHERE)).toBe('same');
  const before = app.snapshot();
  expect(await undo(app.peer, handle)).toMatchObject({ ok: false, error: {
    code: 'rejected',
    message: 'Not undone: “Import a checklist” still stands because the same list was also imported elsewhere.',
  } });
  expect(app.saved.shared.files).toEqual(before.shared);
  expect(app.saved.local.files).toEqual(before.local);
});

it('reports an inverse write failure without claiming the checklist changed', async () => {
  const app = await checklistHost(1);
  const handle = await importChecklist(app);
  const before = app.store.get().firmList;
  const failure = 'Checklist storage temporarily unavailable';
  const restore = failRecoveryWrite(app, ({ deletes }) =>
    deletes?.some(({ kind }) => kind === 'firmList') === true, failure);
  try {
    expect(await undo(app.peer, handle)).toMatchObject({ ok: false, error: { message: failure } });
    expect(app.store.get().firmList).toEqual(before);
  } finally {
    restore();
  }
});

it('leaves the edited deal alone and reports exactly what was reverted elsewhere', async () => {
  const app = await checklistHost(2);
  const handles = await importChecklist(app);
  const [changed, other] = Object.values(app.store.get().deals);
  const items = Object.values(app.store.get().items);
  const edited = items.find((item) => item.dealId === changed.id)!;
  resultValue(await app.store.dispatch(SetItemsOff, { dealId: changed.id, off: [edited.id] }));
  const before = app.store.get().items;
  const revertedIds = items.filter((item) => item.dealId === other.id).map((item) => item.id);
  expect(actionData(await undo(app.peer, handles))).toEqual({
    reverted: { label: 'Checklist import', records: expect.arrayContaining([generalId, ...revertedIds]), count: 4 },
    left: [changed.name],
  });
  const state = app.store.get();
  expect(state.firmList[generalId]).toBeUndefined();
  expect(items.filter((item) => item.dealId === changed.id).map((item) => state.items[item.id]))
    .toEqual(items.filter((item) => item.dealId === changed.id).map((item) => before[item.id]));
  expect(revertedIds.map((id) => state.items[id].off)).toEqual([true, true, true]);
});

it('keeps an imported item held by another list and does not report it as reverted', async () => {
  const app = await checklistHost(1);
  const [dealId] = Object.keys(app.store.get().deals);
  resultValue(await app.store.dispatch(EditDeal, { dealId, sector: 'Solar' }));
  const handles = await importChecklist(app);
  const [first, ...rest] = Object.values(app.store.get().items);
  resultValue(await app.store.dispatch(BringInList, { list: {
    layer: 'sector', name: 'Solar', items: [{ text: first.text }], file: '', fileDate: '',
  } }));
  expect(actionData(await undo(app.peer, handles))).toEqual({
    reverted: { label: 'Checklist import', records: [generalId, ...rest.map((item) => item.id)], count: 3 },
    left: [],
  });
  expect(app.store.get().items[first.id].off).toBe(false);
});

it('refuses an unrelated operation handle before touching any records', async () => {
  const app = await checklistHost(1);
  const handles = await importChecklist(app);
  const [item] = Object.values(app.store.get().items);
  const { opId } = resultValue(await app.store.dispatch(SetItemsOff, { dealId: item.dealId, off: [item.id] }));
  const before = app.snapshot();
  expect(await undo(app.peer, `${handles},${opId}`)).toMatchObject({ ok: false, error: { code: 'rejected' } });
  expect(app.snapshot()).toEqual(before);
});

it('reports no records for an empty handle list and writes nothing', async () => {
  const app = await checklistHost(1);
  await importChecklist(app);
  const before = app.snapshot();
  expect(actionData(await undo(app.peer, ''))).toEqual({
    reverted: { label: 'Checklist import', records: [], count: 0 }, left: [],
  });
  expect(app.snapshot()).toEqual(before);
});

it.each(['a,,b', 'a,a', ','])('refuses the malformed handle %j without writing', async (handle) => {
  const app = await checklistHost(1);
  await importChecklist(app);
  const before = app.snapshot();
  expect(await undo(app.peer, handle)).toMatchObject({ ok: false, error: { code: 'rejected' } });
  expect(app.snapshot()).toEqual(before);
});

it('refuses an unknown undo handle without writing', async () => {
  const app = await checklistHost();
  const before = app.snapshot();
  expect(await undo(app.peer, 'op_none')).toMatchObject({ ok: false, error: {
    code: 'rejected',
    message: 'Use the handle returned by the checklist import',
  } });
  expect(app.snapshot()).toEqual(before);
});

it('names the changed checklist when an import targets a named list', async () => {
  const app = await checklistHost();
  const list = {
    layer: 'sector' as const, name: 'Renewables', items: [{ text: 'Grid connection agreement' }],
    file: '', fileDate: '',
  };
  const imported = resultValue(await app.store.dispatch(BringInList, { list }));
  resultValue(await app.store.dispatch(BringInList, {
    list: { ...list, items: [{ text: 'Grid compliance certificate' }] },
  }));
  expect(await undo(app.peer, imported.opId)).toMatchObject({
    ok: false, error: {
      code: 'rejected',
      message: 'Not undone: “Import a checklist” still stands because the “Renewables” list changed since.',
    },
  });
});
