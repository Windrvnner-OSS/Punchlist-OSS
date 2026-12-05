// @vitest-environment node
import { expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, notFound, ok } from '../../src/domain/result';
import { pc } from './pcs';

async function fixture() {
  const { store } = pc('Folder preview', 'reviewer');
  await store.boot();
  const existing = await store.dispatch(CreateDeal, { name: 'Atlas', folders: [] });
  if (!existing.ok) throw new Error(existing.error.message);
  const dealId = Object.keys(store.get().deals)[0];
  return { store, dealId, session: createCatalogSession(store, { kind: 'outside' }) };
}

it('previews folder counts and identifies a copied room through hosted dispatch', async () => {
  const { store, dealId, session } = await fixture();
  const path = 'D:/Deals/Copy of Atlas';
  store.services.docs.scanFolder = async () => ok({ files: 163, size: '2.1 GB' });
  store.services.docs.sameRoom = async () => ok([{ dealId, files: 163, matched: 163 }]);
  expect(await session.dispatch({ name: 'ScanDealFolder', input: { paths: [path] } })).toEqual({
    ok: true,
    value: { kind: 'action', data: [{
      path, label: 'Copy of Atlas', files: 163, size: '2.1 GB', alreadyListed: false,
      twin: { dealId, files: 163, matched: 163 },
    }] },
  });
  expect(store.get().deals[dealId].folders).toEqual([]);
});

it('returns a typed refusal when the folder cannot be read', async () => {
  const { store, session } = await fixture();
  const path = 'D:/Deals/Missing';
  store.services.docs.scanFolder = async () => fail(notFound('Could not read folder', path));
  expect(await session.dispatch({ name: 'ScanDealFolder', input: { paths: [path] } })).toMatchObject({
    ok: false, error: { kind: 'notFound', recordId: path },
  });
});

it('creates a deal through hosted dispatch with no folder input', async () => {
  const { store, session } = await fixture();
  const result = await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch' } });
  expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
  const deal = Object.values(store.get().deals).find(({ name }) => name === 'Project Birch');
  expect(deal?.folders).toEqual([]);
});

it('creates a deal with 25 typed folders in order using their scanned counts', async () => {
  const { store, session } = await fixture();
  const folders = Array.from({ length: 25 }, (_, index) => ({ path: `D:/Deals/Birch/Room ${index + 1}` }));
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  const result = await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch', folders } });
  expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
  const deal = Object.values(store.get().deals).find(({ name }) => name === 'Project Birch');
  expect(deal?.folders.map(({ path, files, size }) => ({ path, files, size }))).toEqual(
    folders.map(({ path }) => ({ path, files: 16, size: '2 MB' })),
  );
});

it('does not create a deal if any typed folder cannot be read', async () => {
  const { store, session } = await fixture();
  const path = 'D:/Deals/Missing';
  store.services.docs.scanFolder = async () => fail(notFound('Could not read folder', path));
  expect(await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch', folders: [{ path }] } })).toMatchObject({
    ok: false, error: { kind: 'notFound', recordId: path },
  });
  expect(Object.keys(store.get().deals)).toHaveLength(1);
});

it('requires approval before creating a deal with a copied room', async () => {
  const { store, dealId, session } = await fixture();
  store.services.docs.scanFolder = async () => ok({ files: 163, size: '2.1 GB' });
  store.services.docs.sameRoom = async () => ok([{ dealId, files: 163, matched: 163 }]);
  const preview = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', folders: [{ path: 'D:/Deals/Copy of Atlas' }] },
  });
  expect(preview).toMatchObject({ ok: true, value: { kind: 'confirmation', affected: [{ id: dealId }] } });
  expect(Object.keys(store.get().deals)).toHaveLength(1);
  if (!preview.ok || preview.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  const approved = await session.confirm(preview.value.receipt, { kind: 'approve' });
  expect(approved).toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(Object.keys(store.get().deals)).toHaveLength(2);
});

it('adds typed folders and restores a removed folder by its equivalent Windows path', async () => {
  const { store, dealId, session } = await fixture();
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  const path = 'D:/Deals/Atlas/Contracts';
  const folders = [{ path }, { path: 'D:/Deals/Atlas/Finance' }];
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders } })).toMatchObject({ ok: true });
  const input = { dealId, path: path.toLowerCase() + '/' };
  const preview = await session.dispatch({ name: 'RemoveFolder', input });
  if (!preview.ok || preview.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  expect(await session.confirm(preview.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  expect(await session.dispatch({ name: 'RestoreFolder', input })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].folders.map(({ path, files }) => ({ path, files }))).toEqual(
    folders.map(({ path }) => ({ path, files: 16 })),
  );
});

it('reports missing folders, finds their local copies, and refuses a stale placement batch', async () => {
  const { store, dealId, session } = await fixture();
  const folder = 'D:/Deals/Atlas/Contracts';
  const local = 'E:/Rooms/Atlas/Contracts';
  const other = 'D:/Deals/Atlas/Finance';
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  expect(await session.dispatch({
    name: 'AddFolders', input: { dealId, folders: [{ path: folder }, { path: other }] },
  })).toMatchObject({ ok: true });
  const places = [{ dealId, folder, local }, { dealId, folder: other, local: 'E:/Rooms/Atlas/Finance' }];
  store.services.docs.findFolders = async () => ok({
    placed: 0, missing: 2, tops: [{ top: 'D:/Deals/Atlas', folders: places.map(({ dealId, folder }) => ({
      dealId, folder,
    })) }],
  });
  store.services.docs.locateTop = async () => ok(places);
  expect(await session.dispatch({ name: 'MissingFolders', input: { dealId } })).toMatchObject({
    ok: true, value: { data: [{ folder, reason: 'missing' }, { folder: other, reason: 'missing' }] },
  });
  expect(await session.dispatch({
    name: 'LocateDealFolder', input: { dealId, folder, path: 'E:/Rooms/Atlas' },
  })).toMatchObject({ ok: true, value: { data: { candidates: places } } });
  const removal = await session.dispatch({ name: 'RemoveFolder', input: { dealId, path: folder } });
  if (!removal.ok || removal.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  expect(await session.confirm(removal.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  store.services.docs.placeFolders = async () => { throw new Error('A stale batch must not reach placement'); };
  const placements = places.map(({ folder, local }) => ({ folder, local }));
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } })).toMatchObject({
    ok: false, error: { kind: 'conflict' },
  });
});

it('uses a selected local copy without changing the recorded folder path', async () => {
  const { store, dealId, session } = await fixture();
  const folder = 'D:/Deals/Atlas/Contracts';
  const local = 'E:/Rooms/Atlas/Contracts';
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders: [{ path: folder }] } }))
    .toMatchObject({ ok: true });
  const placed: { dealId: string; folder: string; local: string }[] = [];
  store.services.docs.placeFolders = async (placements) => {
    placed.push(...placements);
    return ok(placements.length);
  };
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements: [{ folder, local }] } }))
    .toMatchObject({ ok: true, value: { data: [{ dealId, folder, local, placed: true }] } });
  expect(placed).toEqual([{ dealId, folder, local }]);
  expect(store.get().deals[dealId].folders[0].path).toBe(folder);
});
