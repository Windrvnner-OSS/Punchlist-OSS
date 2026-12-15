// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { BringInList, SetItemsOff } from '../../src/app/commands/checklist';
import { EditDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import * as undoCommand from '../../src/app/commands/undo';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { resultValue } from '../../src/domain/result';
import { actionData, checklistHost, generalId } from './hostedChecklistFixture';
import { ELSEWHERE } from '../adapters/memRepo';
import { failRecoveryWrite, recoveryApp } from './recoveryKit';

type App = Awaited<ReturnType<typeof checklistHost>>;
type Peer = App['peer'];

async function importChecklist(app: App, choices?: Parameters<App['apply']>[1]) {
  const { preview } = actionData<{ preview: string }>(await app.preview());
  return actionData<{ undo: { handle: string } }>(await app.apply(preview, choices)).undo.handle;
}

const undo = (peer: Peer, handle: string) => peer.dispatch({ name: 'UndoChecklistImport', input: { handle } });

async function undoWithNotes(peer: Peer, handle: string) {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    return { result: await undo(peer, handle), notes };
  } finally {
    installErrorNotes(undefined);
  }
}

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
    recordId: generalId,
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
  const { result, notes } = await undoWithNotes(app.peer, handles);
  expect(result).toMatchObject({ ok: false, error: {
    code: 'rejected',
    recordId: generalId, message: expect.stringContaining('the list changed since'),
  } });
  expect(notes).toContainEqual({
    what: expect.stringContaining(`checking a checklist import before Undo (${generalId}, operation `),
    text: 'Changed on another PC since it was read, so nothing was changed',
  });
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
  const refusal = vi.spyOn(undoCommand, 'undoRefusal');
  try {
    expect(await undo(app.peer, handle)).toMatchObject({ ok: false, error: {
      code: 'rejected',
      recordId: generalId, message: expect.stringContaining('the same list was also imported elsewhere'),
    } });
    expect(refusal).toHaveBeenCalledWith('BringInList', 'the same list was also imported elsewhere',
      app.store.get().ops[handle.split(',')[0]].input, generalId);
  } finally {
    refusal.mockRestore();
  }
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

it('leaves a deal alone and keeps each storage error when its records cannot load', async () => {
  const app = await checklistHost(1);
  const handle = await importChecklist(app);
  app.peer.dispose();
  app.store.closing();
  await app.repo.close();
  const restarted = recoveryApp(app.saved);
  await restarted.store.boot();
  const [deal] = Object.values(restarted.store.get().deals);
  const list = restarted.repo.list.bind(restarted.repo);
  const refusal = vi.spyOn(restarted.repo, 'list').mockImplementation(async (kind, dealId) => {
    if (dealId === deal.id && (kind === 'question' || kind === 'item')) {
      return { ok: false, error: { kind: 'failed', message: `Could not read ${kind} records` } };
    }
    return list(kind, dealId);
  });
  const peer = createCatalogSession(restarted.store);
  try {
    const { result, notes } = await undoWithNotes(peer, handle);
    expect(actionData(result)).toEqual({
      reverted: { label: 'Checklist import', records: [generalId], count: 1 }, left: [deal.name],
    });
    expect(notes.map(({ text }) => text)).toEqual(
      expect.arrayContaining(['Could not read question records', 'Could not read item records']),
    );
  } finally {
    refusal.mockRestore();
    peer.dispose();
  }
});

it('keeps the original conflict when the checklist Undo write replaces it with a refusal', async () => {
  const app = await checklistHost(1);
  const handle = await importChecklist(app);
  const failure = 'The shared checklist acquired a conflicting version before the inverse write';
  const transact = app.repo.transaction.bind(app.repo);
  const write = vi.spyOn(app.repo, 'transaction').mockImplementation(async (tx) => {
    if (tx.deletes?.some(({ id }) => id === generalId)) {
      return { ok: false, error: { kind: 'conflict', message: failure, recordId: generalId } };
    }
    return transact(tx);
  });
  try {
    const { result, notes } = await undoWithNotes(app.peer, handle);
    expect(result).toMatchObject({ ok: false, error: {
      recordId: generalId, message: expect.stringContaining('the list changed since'),
    } });
    expect(notes).toContainEqual({
      what: expect.stringContaining(`undoing a checklist import (${generalId}, operation `),
      text: failure,
    });
  } finally {
    write.mockRestore();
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
  const { result, notes } = await undoWithNotes(app.peer, handles);
  expect(actionData(result)).toEqual({
    reverted: { label: 'Checklist import', records: expect.arrayContaining([generalId, ...revertedIds]), count: 4 },
    left: [changed.name],
  });
  expect(notes).toContainEqual({
    what: `undoing checklist import changes in “${changed.name}” (${changed.id})`,
    text: `Not undone: “Add checklist items” still stands because “${edited.text}” changed since.`,
  });
  const state = app.store.get();
  expect(state.firmList[generalId]).toBeUndefined();
  expect(items.filter((item) => item.dealId === changed.id).map((item) => state.items[item.id]))
    .toEqual(items.filter((item) => item.dealId === changed.id).map((item) => before[item.id]));
  expect(revertedIds.map((id) => state.items[id].off)).toEqual([true, true, true]);
});

async function importWithHeldItem() {
  const app = await checklistHost(1);
  const [dealId] = Object.keys(app.store.get().deals);
  resultValue(await app.store.dispatch(EditDeal, { dealId, sector: 'Solar' }));
  const handles = await importChecklist(app);
  const [first, ...rest] = Object.values(app.store.get().items);
  resultValue(await app.store.dispatch(BringInList, { list: {
    layer: 'sector', name: 'Solar', items: [{ text: first.text }], file: '', fileDate: '',
  } }));
  return { app, handles, first, rest };
}

it('keeps an imported item held by another list and does not report it as reverted', async () => {
  const { app, handles, first, rest } = await importWithHeldItem();
  expect(actionData(await undo(app.peer, handles))).toEqual({
    reverted: { label: 'Checklist import', records: [generalId, ...rest.map((item) => item.id)], count: 3 },
    left: [],
  });
  expect(app.store.get().items[first.id].off).toBe(false);
});

it('never writes a held item during Undo, even if a follow-up write would fail', async () => {
  const { app, handles, first, rest } = await importWithHeldItem();
  const failure = 'This already-held item cannot be written';
  const restore = failRecoveryWrite(app, ({ writes }) => writes.some(({ id }) => id === first.id), failure);
  try {
    expect(actionData(await undo(app.peer, handles))).toEqual({
      reverted: { label: 'Checklist import', records: [generalId, ...rest.map(({ id }) => id)], count: 3 },
      left: [],
    });
    expect(app.store.get().items[first.id]).toEqual(first);
  } finally {
    restore();
  }
});

it('keeps held items on when retrying a failed checklist Undo write', async () => {
  const { app, handles, first, rest } = await importWithHeldItem();
  const blocked = rest[0];
  const restore = failRecoveryWrite(app, ({ writes }) =>
    writes.some(({ id }) => id === blocked.id), 'The checklist items could not be written');
  try {
    const { result } = await undoWithNotes(app.peer, handles);
    expect(actionData(result)).toMatchObject({ left: [app.store.get().deals[first.dealId].name] });
  } finally {
    restore();
  }
  const [failed] = app.store.interruptedOps();
  expect(failed).toMatchObject({ command: 'Undo', state: 'failed' });
  expect(await app.peer.dispatch({ name: 'Retry', input: { opId: failed.id } })).toMatchObject({ ok: true });
  expect(app.store.get().items[first.id]).toEqual(first);
  expect(rest.map(({ id }) => app.store.get().items[id].off)).toEqual([true, true]);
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
      recordId: app.store.get().ops[imported.opId].targets[0],
      message: expect.stringContaining("the “Renewables” list changed since"),
    },
  });
});

it('restores the prior list and takes both new split items out of the deal', async () => {
  const parts = ['The report is complete.', 'The report is signed.'];
  const app = await checklistHost(1, ['The report is complete and signed.']);
  resultValue(await app.changeList());
  const before = app.store.get().firmList[generalId].items;
  app.store.services.ai.reword = async () => ({ ok: true, value: [{ at: 0, parts }] });
  const handle = await importChecklist(app, { useReword: [0] });
  const added = Object.values(app.store.get().items).filter(({ text }) => parts.includes(text));
  expect(added.map(({ text }) => text).sort()).toEqual([...parts].sort());
  actionData(await undo(app.peer, handle));
  expect(app.store.get().firmList[generalId].items).toEqual(before);
  expect(added.map(({ id }) => app.store.get().items[id].off)).toEqual([true, true]);
});
