// @vitest-environment node
import { deferred } from '../desktop/hostLifecycleHarness';
import { windowCatalog } from '../../src/app/windowCatalog';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import {
  AddFolders, CreateDeal, DeleteDeal, RecordIndexingProgress, RemoveFolder,
} from '../../src/app/commands/deals';
import {
  addDealFolders, chosenDealFolder, droppedFolderPaths, pickDealFolders,
  readDealFolder, removeWaitingFolder, restoreDealFolder, waitingFolderOverlap, type DealForm,
} from '../../src/app/dealFolders';
import { createDealFromForm, findDealTwin, openDeleteDeal } from '../../src/app/dealSetup';
import { matchingDealKinds } from '../../src/app/dupes';
import { locate, openLocate } from '../../src/app/relink';
import { flushKeptDrafts, initializeKeptText, readKeptDraft } from '../../src/app/keptText';
import { fail, ok, type Result } from '../../src/domain/result';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { PORTFOLIO_ASSETS } from '../fixtures/portfolioQuestions';
import { pc } from './pcs';

const root = 'D:/Transactions/Project Lucérne/VDR/';
const debt = { path: root + 'Financing', label: 'Financing', files: 163, size: '2.1 GB' };
const permits = { path: root + 'Permitting', label: 'Permitting', files: 98, size: '1.4 GB' };
const insurance = { path: root + 'Insurance', label: 'Insurance', files: 37, size: '0.4 GB' };
const form: DealForm = {
  name: 'Lucérne', counterparty: 'Northwind Infrastructure', kinds: { sector: 'Renewable power' },
  folders: [], error: '', busy: false,
};

async function fixture() {
  const { store, repo } = pc('Deal folder fixture', 'reviewer');
  await store.boot();
  return { store, repo };
}

const local = new MemoryLocal();
beforeAll(() => initializeKeptText(local));

describe('folder actions run without a window', () => {
  it('removes only the chosen waiting folder when two labels are the same', () => {
    const duplicateLabel = { ...permits, label: debt.label };
    const waiting = [debt, duplicateLabel, insurance];
    expect(removeWaitingFolder(waiting, permits.path)).toEqual([debt, insurance]);
    expect(removeWaitingFolder(waiting, debt.path)).toEqual([duplicateLabel, insurance]);
    expect(waiting).toEqual([debt, duplicateLabel, insurance]);
  });

  it('uses the native picker and path service, with the same folder-input and drop fallbacks', async () => {
    const { store } = await fixture();
    const fs = store.services.fs;
    const file = new File([new Uint8Array([7])], 'Interconnection agreement.pdf');
    Object.defineProperty(file, 'webkitRelativePath', { value: 'Interconnection/Interconnection agreement.pdf' });
    expect(pickDealFolders(store)).toBeNull();
    expect(chosenDealFolder(store, [file], [])).toEqual({
      path: 'Interconnection', label: 'Interconnection', files: 1, size: '0.0 GB',
    });
    expect(droppedFolderPaths(store, [file], [{ name: 'Due diligence' }])).toEqual(['Due diligence']);
    expect(droppedFolderPaths(store, [file], [])).toEqual([file.name]);
    fs.pickFolders = vi.fn(async () => ok([debt.path, permits.path]));
    fs.pathFor = vi.fn((picked: File) => debt.path + '/' + picked.name);
    await expect(pickDealFolders(store)).resolves.toEqual([debt.path, permits.path]);
    expect(chosenDealFolder(store, [file], [])?.path).toBe(debt.path);
    expect(chosenDealFolder(store, [file], [debt])).toBeUndefined();
    expect(droppedFolderPaths(store, [file], [{ name: 'Due diligence' }])).toEqual([debt.path + '/' + file.name]);
    fs.pickFolders = async () => fail({ kind: 'unreachable', message: 'Folder picker closed' });
    await expect(pickDealFolders(store)).resolves.toEqual([]);
  });

  it('shows a rejected native picker on the open form and the Locate dialog', async () => {
    const { store } = await fixture();
    const message = 'The folder picker is unavailable';
    store.services.fs.pickFolders = vi.fn().mockRejectedValue(new Error(message));
    store.ui({ newDeal: { ...form, folders: [debt] } });
    await pickDealFolders(store);
    expect(store.get().ui.newDeal).toMatchObject({ error: message, folders: [debt] });
    openLocate(store);
    await locate(store, root);
    expect(store.get().ui.locate).toMatchObject({ error: message, busy: false });
  });

  it('does not leave deletion available when the snapshot read rejects', async () => {
    const { store, repo } = await fixture();
    const { deal } = await createDealFromForm(store, form);
    const message = 'The delete snapshot is unavailable';
    vi.spyOn(repo, 'seen').mockRejectedValue(new Error(message));
    await openDeleteDeal(store, deal!.id);
    expect(store.get().ui.deleteDeal).toBeNull();
    expect(store.get().ui.toasts.at(-1)?.text).toBe(message);
    expect(store.get().deals[deal!.id]).toBeDefined();
  });

  it('refuses same and nested paths before reading and keeps a late scan with the typed draft', async () => {
    const { store } = await fixture();
    const { keptNewDeal, NewDealDraftSession } = await import('../../src/app/newDealDraft');
    const draft = new NewDealDraftSession(true, () => {});
    const open = { ...form, folders: [debt] };
    draft.open(open);
    store.ui({ newDeal: open });
    let finish!: (value: Result<{ files: number; size: string }>) => void;
    const scan = vi.spyOn(store.services.docs, 'scanFolder').mockImplementation(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    await readDealFolder(store, draft, open, debt.path.toUpperCase() + '/');
    await readDealFolder(store, draft, open, debt.path + '/Lender comments');
    expect(store.get().ui.toasts.at(-1)?.text).toBe('That folder is inside Financing, already on the list');
    await readDealFolder(store, draft, open, root);
    expect(store.get().ui.toasts.at(-1)?.text).toBe('Financing, already on the list, is inside that folder');
    expect(scan).not.toHaveBeenCalled();
    expect(waitingFolderOverlap([debt], { path: root, label: 'Data room' })).toBe(
      'Financing, waiting to be added, overlaps Data room',
    );
    expect(waitingFolderOverlap([debt], permits)).toBeNull();

    const reading = readDealFolder(store, draft, open, permits.path);
    await readDealFolder(store, draft, open, permits.path);
    expect(scan).toHaveBeenCalledExactlyOnceWith(permits.path);
    draft.keep(open, 'D:/Transactions/Still typing');
    store.ui({ newDeal: null });
    draft.close();
    finish(ok({ files: permits.files, size: permits.size }));
    await expect(reading).resolves.toBe(false);
    expect(keptNewDeal()).toMatchObject({
      name: 'Lucérne', path: 'D:/Transactions/Still typing', folders: [debt, permits], reading: [],
    });
    expect(flushKeptDrafts()).toBe(true);
    expect(readKeptDraft(local.read(KEPT_TEXT_KEY), 'new-deal', 'new')).toEqual(keptNewDeal());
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
    const { deal } = await createDealFromForm(store, { ...form, folders: [debt, permits, insurance] });
    expect(deal).toBeDefined();
    const id = deal!.id;
    expect(index.mock.calls.map(([, folders]) => folders.map(({ path }) => path))).toEqual([
      [debt.path, permits.path, insurance.path],
    ]);
    await vi.waitFor(() => expect(committed.get(permits.path)).toMatchObject({
      id, folders: expect.arrayContaining([expect.objectContaining({ path: permits.path })]),
    }));
    await store.dispatch(RemoveFolder, { dealId: id, path: permits.path });
    expect((await addDealFolders(store, id, [permits])).ok).toBe(true);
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
    expect(await restoreDealFolder(store, id, finished)).toBe(true);
    expect(index).toHaveBeenCalledTimes(2);
    const existing = store.get().deals[id];
    const { NewDealDraftSession } = await import('../../src/app/newDealDraft');
    const draft = new NewDealDraftSession(false, () => {});
    await expect(readDealFolder(store, draft, form, unfinished.path, existing)).resolves.toBe(true);
    expect(index.mock.calls[2][1]).toEqual([partial]);
    expect(store.get().deals[id].removed).toEqual([]);
  });
});

describe('deal checks with the repository and document service', () => {
  it('checks the data room across over 100 deals and reports a refused room read', async () => {
    const { store } = await fixture();
    const stages = [
      'Construction Loan', 'Operating Portfolio', 'Refinancing', 'Tax Equity', 'Asset Acquisition',
      'Holdco Loan', 'Sponsor Recapitalization', 'Development Facility', 'Grid Upgrade',
    ];
    for (const asset of PORTFOLIO_ASSETS) {
      for (const stage of stages) {
        const created = await createDealFromForm(store, { ...form, name: `${asset} ${stage}` });
        expect(created.deal).toBeDefined();
      }
    }
    await createDealFromForm(store, form);
    const ids = Object.keys(store.get().deals);
    expect(ids.length).toBeGreaterThan(100);
    const room = { dealId: ids[0], files: 540, matched: 478 };
    const sameRoom = vi.spyOn(store.services.docs, 'sameRoom').mockResolvedValue(ok([room]));
    await expect(findDealTwin(store, { ...form, folders: [debt] })).resolves.toEqual({
      dealId: ids[0], named: false, room,
    });
    expect(sameRoom).toHaveBeenCalledExactlyOnceWith([debt.path], ids);
    sameRoom.mockResolvedValue(fail({ kind: 'unreachable', message: 'The room could not be reached' }));
    await expect(findDealTwin(store, { ...form, folders: [debt] })).rejects.toThrow('The room could not be reached');
    expect(matchingDealKinds({ product: ' DEBT ', sector: ' ', technology: 'Solar' }, {
      product: 'Debt', sector: '', technology: 'Wind',
    })).toEqual(['product']);
  });

  it('an old deletion preview refusal does not close a second opening of the same deal', async () => {
    const { store, repo } = await fixture();
    const { deal } = await createDealFromForm(store, form);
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
    const { deal } = await createDealFromForm(store, form);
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

describe('window folder requests (#1739)', () => {
  it('preserves the form on picker cancel and retries a typed path through Create', async () => {
    const { store } = await fixture();
    const { windowCatalog } = await import('../../src/app/windowCatalog');
    const { NewDealDraftSession } = await import('../../src/app/newDealDraft');
    const draft = new NewDealDraftSession(false, () => {}, store);
    draft.open(form);
    const { dispatch } = windowCatalog(store);
    store.ui({ newDeal: form });
    store.services.fs.pickFolders = vi.fn().mockResolvedValue(ok([]));
    const scan = vi.spyOn(store.services.docs, 'scanFolder')
      .mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Unavailable' }))
      .mockResolvedValueOnce(ok({ files: permits.files, size: permits.size }));
    expect((await dispatch({ name: 'PickDealFolders', input: { draft } })).ok).toBe(true);
    expect(scan).not.toHaveBeenCalled();
    expect(store.get().ui.newDeal).toEqual(form);
    const submit = () => dispatch({ name: 'SubmitDealFolders', input: { draft, typed: ' ' + permits.path + ' ' } });
    await submit();
    expect(store.get().ui.newDeal).toMatchObject({ ...form, error: `Couldn’t read ${permits.path}` });
    expect(Object.keys(store.get().deals)).toHaveLength(0);
    expect((await submit()).ok).toBe(true);
    expect(scan.mock.calls).toEqual([[permits.path], [permits.path]]);
    expect(Object.values(store.get().deals)[0]).toMatchObject({
      counterparty: form.counterparty, sector: form.kinds?.sector, folders: [expect.objectContaining(permits)],
    });
  });

  it('lets Back preserve the draft and consumes Create Anyway once', async () => {
    const { store } = await fixture();
    const { windowCatalog } = await import('../../src/app/windowCatalog');
    const { NewDealDraftSession } = await import('../../src/app/newDealDraft');
    const draft = new NewDealDraftSession(false, () => {}, store);
    draft.open(form);
    await createDealFromForm(store, form);
    store.ui({ newDeal: form });
    const catalog = windowCatalog(store);
    const submit = async () => {
      const result = await catalog.dispatch({ name: 'SubmitDealFolders', input: { draft, typed: '' } });
      expect(result).toMatchObject({ ok: true, value: { kind: 'confirmation' } });
      if (!result.ok || result.value.kind !== 'confirmation') throw new Error('Expected duplicate warning');
      return result.value.receipt;
    };
    const first = await submit();
    expect((await catalog.dispatch({ name: 'BackFromDealTwin', input: { receipt: first } })).ok).toBe(true);
    expect(store.get().ui.newDeal).toMatchObject(form);
    expect(await catalog.confirm(first, { kind: 'approve' })).toMatchObject({ ok: false });
    const second = await submit();
    expect((await catalog.confirm(second, { kind: 'approve' })).ok).toBe(true);
    expect(await catalog.confirm(second, { kind: 'approve' })).toMatchObject({ ok: false });
    expect(Object.keys(store.get().deals)).toHaveLength(2);
  });
});

it('removes only the selected path when the same waiting row is clicked twice (#1739)', async () => {
  const { store } = await fixture();
  const { windowCatalog } = await import('../../src/app/windowCatalog');
  store.ui({ newDeal: { ...form, folders: [debt, permits] } });
  const { dispatch } = windowCatalog(store);
  const remove = () => dispatch({ name: 'RemoveWaitingFolder', input: { path: debt.path } });
  await Promise.all([remove(), remove()]);
  expect(store.get().ui.newDeal?.folders).toEqual([permits]);
});

it('refuses a draft belonging to another window before scanning (#1739)', async () => {
  const { store } = await fixture();
  const { store: other } = await fixture();
  const { windowCatalog } = await import('../../src/app/windowCatalog');
  const { NewDealDraftSession } = await import('../../src/app/newDealDraft');
  const draft = new NewDealDraftSession(false, () => {}, other);
  store.ui({ newDeal: form });
  other.ui({ newDeal: form });
  draft.open(form);
  const scan = vi.spyOn(store.services.docs, 'scanFolder');
  const result = await windowCatalog(store).dispatch({ name: 'ScanDealFolder', input: { draft, path: debt.path } });
  expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(scan).not.toHaveBeenCalled();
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
  const { deal } = await createDealFromForm(store, form);
  const dealId = deal!.id;
  expect(await store.dispatch(DeleteDeal, { dealId, typedName }, { quiet: true })).toMatchObject(nameMismatch);
  expect(await store.dispatch(DeleteDeal, { dealId, typedName: deal!.name })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId]).toBeUndefined();
});

it.each(changedNames)('typeName rejects %s and accepts the exact name', async (_change, name) => {
  const { store } = await fixture();
  const { deal } = await createDealFromForm(store, form);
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
      const { deal } = await createDealFromForm(store, { ...form, name });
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
