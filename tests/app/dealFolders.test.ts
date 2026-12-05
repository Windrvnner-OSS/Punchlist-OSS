// @vitest-environment node
import { deferred } from '../desktop/hostLifecycleHarness';
import { windowCatalog } from '../../src/app/windowCatalog';
import { describe, expect, it, vi } from 'vitest';
import {
  AddFolders, CreateDeal, DeleteDeal, RecordIndexingProgress, RemoveFolder, RestoreFolder,
} from '../../src/app/commands/deals';
import { openDeleteDeal } from '../../src/app/dealSetup';
import { fail, ok } from '../../src/domain/result';
import { PORTFOLIO_ASSETS } from '../fixtures/portfolioQuestions';
import { pc } from './pcs';

const root = 'D:/Transactions/Project Lucérne/VDR/';
const debt = { path: root + 'Financing', label: 'Financing', files: 163, size: '2.1 GB' };
const permits = { path: root + 'Permitting', label: 'Permitting', files: 98, size: '1.4 GB' };
const insurance = { path: root + 'Insurance', label: 'Insurance', files: 37, size: '0.4 GB' };
const form = {
  name: 'Lucérne', counterparty: 'Northwind Infrastructure', sector: 'Renewable power',
  folders: [],
};

async function fixture() {
  const { store, repo } = pc('Deal folder fixture', 'reviewer');
  await store.boot();
  return { store, repo };
}


async function createFixtureDeal(
  store: Awaited<ReturnType<typeof fixture>>['store'],
  input: Omit<typeof form, 'folders'> & { folders: (typeof debt)[] },
) {
  const before = new Set(Object.keys(store.get().deals));
  expect((await store.dispatch(CreateDeal, { ...input, indexHere: true })).ok).toBe(true);
  return { deal: Object.values(store.get().deals).find(({ id }) => !before.has(id)) };
}

describe('folder actions run without a window', () => {
  it('does not leave deletion available when the snapshot read rejects', async () => {
    const { store, repo } = await fixture();
    const { deal } = await createFixtureDeal(store, form);
    const message = 'The delete snapshot is unavailable';
    vi.spyOn(repo, 'seen').mockRejectedValue(new Error(message));
    await openDeleteDeal(store, deal!.id);
    expect(store.get().ui.deleteDeal).toBeNull();
    expect(store.get().ui.toasts.at(-1)?.text).toBe(message);
    expect(store.get().deals[deal!.id]).toBeDefined();
  });

  it('creating a deal refuses one folder written two ways as listed twice', async () => {
    const { store } = await fixture();
    const same = [{ ...debt, path: 'C:/Deals/A' }, { ...debt, path: 'C:\\deals\\a\\' }];
    const result = await store.dispatch(CreateDeal, { name: 'Lucérne', folders: same, indexHere: true });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('listed twice') } });
  });

  it('indexes committed folders by path, resumes an unfinished restore and skips a complete one', async () => {
    const { store, repo } = await fixture();
    const committed = new Map<string, unknown>();
    const index = vi.spyOn(store.services.docs, 'index').mockImplementation(async (dealId, folders) => {
      const stored = await repo.get('deal', dealId);
      for (const folder of folders) committed.set(folder.path, stored.ok && stored.value?.envelope.data);
      return ok(undefined);
    });
    vi.spyOn(store.services.docs, 'poll').mockResolvedValue(ok({ folders: [], log: [], done: true }));
    const { deal } = await createFixtureDeal(store, { ...form, folders: [debt, permits, insurance] });
    expect(deal).toBeDefined();
    const id = deal!.id;
    expect(index.mock.calls.map(([, folders]) => folders.map(({ path }) => path))).toEqual([
      [debt.path, permits.path, insurance.path],
    ]);
    await vi.waitFor(() => expect(committed.get(permits.path)).toMatchObject({
      id, folders: expect.arrayContaining([expect.objectContaining({ path: permits.path })]),
    }));
    await store.dispatch(RemoveFolder, { dealId: id, path: permits.path });
    expect((await store.dispatch(AddFolders, { dealId: id, folders: [permits], indexHere: true })).ok).toBe(true);
    expect(store.get().deals[id].folders.map(({ path }) => path)).toEqual([debt.path, permits.path, insurance.path]);
    expect(index.mock.calls[1][1]).toEqual([{ ...permits, indexed: 0, reviewed: 0 }]);
    const nested = { ...debt, path: debt.path + '/Term sheets' };
    const refused = await store.dispatch(AddFolders, { dealId: id, folders: [nested], indexHere: true });
    expect(refused.ok).toBe(false);
    expect(index).toHaveBeenCalledTimes(2);

    const completed = { ...debt, indexed: debt.files, reviewed: 12 };
    const partial = { ...insurance, indexed: 15, reviewed: 2 };
    await store.dispatch(RecordIndexingProgress, { dealId: id, folders: [completed, partial], log: [], done: false });
    await store.dispatch(RemoveFolder, { dealId: id, path: debt.path });
    await store.dispatch(RemoveFolder, { dealId: id, path: insurance.path });
    const [finished, unfinished] = store.get().deals[id].removed;
    expect((await store.dispatch(RestoreFolder, { dealId: id, path: finished.path, indexHere: true })).ok).toBe(true);
    expect(index).toHaveBeenCalledTimes(2);
    const restored = await store.dispatch(RestoreFolder, { dealId: id, path: unfinished.path, indexHere: true });
    expect(restored.ok).toBe(true);
    expect(index.mock.calls[2][1]).toEqual([partial]);
    expect(store.get().deals[id].removed).toEqual([]);
  });
});

describe('deal checks with the repository and document service', () => {
  it('an old deletion preview refusal does not close a second opening of the same deal', async () => {
    const { store, repo } = await fixture();
    const { deal } = await createFixtureDeal(store, form);
    const old = deferred<Awaited<ReturnType<NonNullable<typeof repo.seen>>>>();
    vi.spyOn(repo, 'seen').mockImplementationOnce(() => old.promise);
    const opening = openDeleteDeal(store, deal!.id);
    store.ui({ deleteDeal: null });
    await openDeleteDeal(store, deal!.id);
    const current = store.get().ui.deleteDeal;
    old.resolve(fail({ kind: 'failed', message: 'Old read failed' }));
    await opening;
    expect(current?.receipt).toBeDefined();
    expect(store.get().ui.deleteDeal).toEqual(current);
  });

  it('captures what the PC saw when deletion opened and preserves the typed name', async () => {
    const { store, repo } = await fixture();
    const { deal } = await createFixtureDeal(store, form);
    const match = deal!.name;
    const seen = vi.spyOn(repo, 'seen');
    const opening = openDeleteDeal(store, deal!.id);
    expect(store.get().ui.deleteDeal).toMatchObject({ dealId: deal!.id, typed: '' });
    store.ui((ui) => ({ deleteDeal: { ...ui.deleteDeal!, typed: match } }));
    await opening;
    const dialog = store.get().ui.deleteDeal!;
    expect(dialog).toMatchObject({ typed: match, receipt: expect.any(String) });
    expect(seen).toHaveBeenCalledExactlyOnceWith(deal!.id);
    const catalog = windowCatalog(store);
    expect(await catalog.confirm(dialog.receipt!, { kind: 'typeName', name: 'Lucérne' })).toMatchObject({ ok: false });
    expect(store.get().deals[deal!.id]).toBeDefined();
    const final = await catalog.confirm(dialog.receipt!, { kind: 'typeName', name: match });
    if (!final.ok || final.value.kind !== 'confirmation') throw new Error('Expected final delete confirmation');
    expect(await catalog.confirm(final.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
    expect(store.get().deals[deal!.id]).toBeUndefined();
  });
});

const nameMismatch = { ok: false, error: { kind: 'rejected', message: 'Type the deal name exactly to delete it' } };
const changedNames = [
  ['double space', 'Project  Lucérne'],
  ['non-breaking space', 'Project\u00a0Lucérne'],
  ['different capitals', 'project Lucérne'],
  ['missing accent', 'Project Lucerne'],
  ['leading space', ' Project Lucérne'],
  ['trailing space', 'Project Lucérne '],
];

it.each(changedNames)('DeleteDeal rejects %s and accepts the exact name', async (_change, typedName) => {
  const { store } = await fixture();
  const { deal } = await createFixtureDeal(store, form);
  const dealId = deal!.id;
  expect(await store.dispatch(DeleteDeal, { dealId, typedName }, { quiet: true })).toMatchObject(nameMismatch);
  expect(await store.dispatch(DeleteDeal, { dealId, typedName: deal!.name })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId]).toBeUndefined();
});

it.each(changedNames)('typeName rejects %s and accepts the exact name', async (_change, name) => {
  const { store } = await fixture();
  const { deal } = await createFixtureDeal(store, form);
  await openDeleteDeal(store, deal!.id);
  const receipt = store.get().ui.deleteDeal!.receipt!;
  const catalog = windowCatalog(store);
  expect(await catalog.confirm(receipt, { kind: 'typeName', name })).toMatchObject(nameMismatch);
  expect(await catalog.confirm(receipt, { kind: 'typeName', name: deal!.name })).toMatchObject({
    ok: true, value: { kind: 'confirmation', stage: 'deleteFinal' },
  });
  expect(store.get().deals[deal!.id]).toBeDefined();
});

it('requires exact delete confirmation across 120 deal names', async () => {
  const { store } = await fixture();
  const projects = ['Atlas', 'Lucérne', ...PORTFOLIO_ASSETS.slice(0, 10)];
  const areas = ['North', 'South', 'East', 'West', 'Central', 'Coastal', 'Valley', 'Harbor', 'Ridge', 'Meadow'];
  for (const project of projects) {
    for (const area of areas) {
      const name = `Project ${project} ${area}`;
      const { deal } = await createFixtureDeal(store, { ...form, name });
      await openDeleteDeal(store, deal!.id);
      const receipt = store.get().ui.deleteDeal!.receipt!;
      const catalog = windowCatalog(store);
      const altered = `Project  ${project} ${area}`;
      expect(await catalog.confirm(receipt, { kind: 'typeName', name: altered }), name).toMatchObject(nameMismatch);
      expect(await catalog.confirm(receipt, { kind: 'typeName', name }), name).toMatchObject({
        ok: true, value: { kind: 'confirmation', stage: 'deleteFinal' },
      });
      expect(await store.dispatch(DeleteDeal, { dealId: deal!.id, typedName: altered }), name)
        .toMatchObject(nameMismatch);
      expect(await store.dispatch(DeleteDeal, { dealId: deal!.id, typedName: name }), name)
        .toMatchObject({ ok: true });
    }
  }
});
