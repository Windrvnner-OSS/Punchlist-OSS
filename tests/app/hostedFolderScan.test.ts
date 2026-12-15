import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { AddFolders, CreateDeal, RemoveFolder } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, notFound, ok, resultValue } from '../../src/domain/result';
import type { FolderPlace } from '../../src/ports';
import { idOf, pc as nodePc, pdf, put, tmp } from '../backend/docsKit';
import { pc } from './pcs';

vi.setConfig(processDeadlines('testTimeout'));

async function fixture() {
  const { store } = pc('Folder preview', 'reviewer');
  await store.boot();
  const existing = await store.dispatch(CreateDeal, { name: 'Atlas', folders: [] });
  if (!existing.ok) throw chained(existing.error.message, existing.error);
  const dealId = Object.keys(store.get().deals)[0];
  return { store, dealId, session: createCatalogSession(store) };
}

const roomPathMessage = 'Give the full path of the data room folder';

it.each(['ScanDealFolder', 'AddFolders', 'CreateDeal'])('%s refuses a mixed list before scanning', async (name) => {
  const { store, dealId, session } = await fixture();
  const paths = ['D:/Deals/Atlas/Contracts', 'Finance'];
  const folders = paths.map((path) => ({ path }));
  const input = name === 'ScanDealFolder' ? { dealId, paths }
    : name === 'AddFolders' ? { dealId, folders } : { name: 'Birch', folders };
  const scan = vi.spyOn(store.services.docs, 'scanFolder');
  expect(await session.dispatch({ name, input })).toMatchObject({
    ok: false, error: { kind: 'invalid', message: roomPathMessage },
  });
  expect(scan).not.toHaveBeenCalled();
  expect(Object.keys(store.get().deals)).toEqual([dealId]);
  expect(store.get().deals[dealId].folders).toEqual([]);
});

it.each(['LocateDealFolder', 'UseLocatedFolders'])('%s refuses a relative local path before lookup', async (name) => {
  const { store, dealId, session } = await fixture();
  const folder = 'D:/Deals/Atlas/Contracts';
  const selected = 'Room/Contracts';
  const input = name === 'LocateDealFolder' ? { dealId, folder, path: selected }
    : { dealId, placements: [{ folder, local: selected }] };
  const find = vi.spyOn(store.services.docs, 'findFolders');
  const place = vi.spyOn(store.services.docs, 'placeFolders');
  expect(await session.dispatch({ name, input })).toMatchObject({
    ok: false, error: { kind: 'invalid', message: roomPathMessage },
  });
  expect(find).not.toHaveBeenCalled();
  expect(place).not.toHaveBeenCalled();
});

const wrongPlatform = process.platform === 'win32' ? '/Local/Finance' : 'D:/Local/Finance';

it('refuses a non-native path later in the list before scanning any folder', async () => {
  const { store, session } = await fixture();
  const root = tmp();
  const { docs } = nodePc(root, 'office');
  store.services.docs = docs;
  const scan = vi.spyOn(docs, 'scanFolder');
  const input = { paths: [root, wrongPlatform] };
  expect(await session.dispatch({ name: 'ScanDealFolder', input })).toEqual({
    ok: false, error: { kind: 'rejected', message: roomPathMessage },
  });
  expect(scan).not.toHaveBeenCalled();
});

it('refuses a non-native local selection before discovering missing folders', async () => {
  const { store, dealId, session } = await fixture();
  const { docs } = nodePc(tmp(), 'office');
  store.services.docs = docs;
  const find = vi.spyOn(docs, 'findFolders');
  const folder = 'D:/Deals/Atlas/Contracts';
  const input = { dealId, folder, path: wrongPlatform };
  expect(await session.dispatch({ name: 'LocateDealFolder', input })).toEqual({
    ok: false, error: { kind: 'rejected', message: roomPathMessage },
  });
  expect(find).not.toHaveBeenCalled();
});

it('validates all selected paths on the host before placing any of them', async () => {
  const { store, dealId, session } = await fixture();
  const folders = ['Contracts', 'Finance'].map((name) => ({ path: `D:/Deals/Atlas/${name}` }));
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders } })).toMatchObject({ ok: true });
  const root = tmp();
  const { docs } = nodePc(root, 'office');
  store.services.docs = docs;
  const place = vi.spyOn(docs, 'placeFolders');
  const placements = [
    { folder: folders[0].path, local: path.join(root, 'Contracts') },
    { folder: folders[1].path, local: wrongPlatform },
  ];
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } })).toEqual({
    ok: false, error: { kind: 'rejected', message: roomPathMessage },
  });
  expect(place).not.toHaveBeenCalled();
});

it('previews the same combined room twin that creation asks to approve', async () => {
  const { store, dealId, session } = await fixture();
  const path = 'D:/Deals/Copy of Atlas';
  const paths = [path, 'D:/Deals/Atlas Finance'];
  const twin = { dealId, files: 163, matched: 163 };
  const checks: string[][] = [];
  store.services.docs.scanFolder = async () => ok({ files: 163, size: '2.1 GB' });
  store.services.docs.sameRoom = async (checked) => {
    checks.push(checked);
    return ok(checked.length === 2 ? [twin] : []);
  };
  expect(await session.dispatch({ name: 'ScanDealFolder', input: { paths } })).toEqual({
    ok: true,
    value: { kind: 'action', data: [
      { path, label: 'Copy of Atlas', files: 163, size: '2.1 GB', alreadyListed: false, twin },
      { path: paths[1], label: 'Atlas Finance', files: 163, size: '2.1 GB', alreadyListed: false, twin },
    ] },
  });
  expect(checks).toEqual([paths]);
  expect(await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', folders: paths.map((path) => ({ path })) },
  })).toMatchObject({ ok: true, value: { kind: 'confirmation', affected: [{ id: dealId }] } });
  expect(checks).toEqual([paths, paths]);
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
  expect(preview).toMatchObject({
    ok: true, value: { impact: { twin: { documentsMatched: 163, documentsInNewFolders: 163 } } },
  });
  expect(Object.keys(store.get().deals)).toHaveLength(1);
  if (!preview.ok || preview.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  const approved = await session.confirm(preview.value.receipt, { kind: 'approve' });
  expect(approved).toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(Object.keys(store.get().deals)).toHaveLength(2);
});

/** a deal named Birch for North Capital exists; the new folders hold a part of its data room */
async function partialOverlapFixture() {
  const { store, session } = await fixture();
  const made = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', counterparty: 'North Capital', technology: 'Solar PV', folders: [] },
  });
  expect(made).toMatchObject({ ok: true, value: { kind: 'command' } });
  const birch = Object.values(store.get().deals).find(({ name }) => name === 'Project Birch')!.id;
  store.services.docs.scanFolder = async () => ok({ files: 163, size: '2.1 GB' });
  store.services.docs.sameRoom = async () => ok([]);
  const overlap = vi.fn(async () => ok({ dealId: birch, files: 163, matched: 3, documents: 10 }));
  store.services.docs.roomOverlap = overlap;
  return { store, session, birch, overlap };
}

it('shows how many documents a partly overlapping room shares once the name and counterparty match', async () => {
  const { session, birch, overlap } = await partialOverlapFixture();
  const preview = await session.dispatch({
    name: 'CreateDeal', input: {
      name: 'Birch', counterparty: 'North Capital', product: 'Merchant', sector: 'Energy', technology: 'Wind',
      folders: [{ path: 'D:/Deals/Birch 2' }],
    },
  });
  expect(overlap).toHaveBeenCalledExactlyOnceWith(['D:/Deals/Birch 2'], birch);
  expect(preview).toMatchObject({ ok: true, value: { kind: 'confirmation', affected: [{ id: birch }], impact: { twin: {
    counterparty: 'North Capital', newCounterparty: 'North Capital', technology: 'Solar PV', newTechnology: 'Wind',
    structure: '', newStructure: 'Merchant', sector: '', newSector: 'Energy',
    documentsMatched: 3, documentsInExistingRoom: 10, documentsInNewFolders: 163,
  } } } });
});

it('reports 0 documents when the folders hold none of a twin\'s room', async () => {
  const { store, session, birch } = await partialOverlapFixture();
  store.services.docs.roomOverlap = async () => ok({ dealId: birch, files: 163, matched: 0, documents: 10 });
  const preview = await session.dispatch({
    name: 'CreateDeal',
    input: { name: 'Birch', counterparty: 'North Capital', folders: [{ path: 'D:/Deals/Birch 2' }] },
  });
  expect(preview).toMatchObject({ ok: true, value: { impact: { twin: {
    documentsMatched: 0, documentsInExistingRoom: 10, documentsInNewFolders: 163,
  } } } });
});

it('reports the count as not compared when no folders were given', async () => {
  const { session, overlap } = await partialOverlapFixture();
  const preview = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', counterparty: 'North Capital', folders: [] },
  });
  expect(preview).toMatchObject({ ok: true, value: { impact: { twin: {
    documentsMatched: null, documentsInExistingRoom: null, documentsInNewFolders: null,
  } } } });
  expect(overlap).not.toHaveBeenCalled();
});

it('does not ask about a deal only because a few of its documents are in the new folders', async () => {
  const { session, overlap } = await partialOverlapFixture();
  const created = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Cedar', counterparty: 'South Capital', folders: [{ path: 'D:/Deals/Cedar' }] },
  });
  expect(created).toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(overlap).not.toHaveBeenCalled();
});

it('neither previews nor asks about a partly overlapping room when folders are added or scanned', async () => {
  const { store, session, birch, overlap } = await partialOverlapFixture();
  const added = await session.dispatch({
    name: 'AddFolders', input: { dealId: birch, folders: [{ path: 'D:/Deals/Birch 2' }] },
  });
  expect(added).toMatchObject({ ok: true, value: { kind: 'command' } });
  const scanned = resultValue(await session.dispatch({
    name: 'ScanDealFolder', input: { dealId: birch, paths: ['D:/Deals/Birch 2'] },
  }));
  expect(JSON.stringify(scanned)).not.toContain('twin');
  expect(overlap).not.toHaveBeenCalled();
  expect(Object.keys(store.get().deals)).toHaveLength(2);
});

it('adds typed folders and restores a removed folder by its equivalent Windows path', async () => {
  const { store, dealId, session } = await fixture();
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  const path = 'D:/Deals/Atlas/Contracts';
  const folders = [{ path, label: 'Signed agreements' }, { path: 'D:/Deals/Atlas/Finance', label: 'Finance' }];
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders } })).toMatchObject({ ok: true });
  const input = { dealId, path: path.toLowerCase() + '/' };
  const preview = await session.dispatch({ name: 'RemoveFolder', input });
  expect(preview).toMatchObject({ ok: true, value: { kind: 'confirmation', impact: { path } } });
  expect(store.get().deals[dealId].folders).toHaveLength(2);
  if (!preview.ok || preview.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  expect(await session.confirm(preview.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  expect(await session.dispatch({ name: 'RestoreFolder', input })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].folders.map(({ path, label, files }) => ({ path, label, files }))).toEqual(
    folders.map((folder) => ({ ...folder, files: 16 })),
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
  const top = 'D:/Deals/Atlas';
  const picked = 'E:/Rooms/Atlas';
  const locate = vi.spyOn(store.services.docs, 'locateTop').mockImplementation(async (_ids, from, to) =>
    ok(from === top && to === picked ? places : []));
  expect(await session.dispatch({ name: 'MissingFolders', input: { dealId } })).toMatchObject({
    ok: true, value: { data: [{ folder, top, reason: 'missing' }, { folder: other, top, reason: 'missing' }] },
  });
  expect(await session.dispatch({
    name: 'LocateDealFolder', input: { dealId, folder: folder.toLowerCase() + '/', path: picked },
  })).toMatchObject({ ok: true, value: { data: { candidates: places } } });
  expect(locate).toHaveBeenCalledOnce();
  const pickedFolder = places[0];
  const removal = await session.dispatch({ name: 'RemoveFolder', input: { dealId, path: folder } });
  if (!removal.ok || removal.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  expect(await session.confirm(removal.value.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
  const place = vi.spyOn(store.services.docs, 'placeFolders');
  const placements = [...places].reverse().map(({ folder, local }) => ({ folder, local }));
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } })).toMatchObject({
    ok: false, error: {
      kind: 'conflict', recordId: pickedFolder.folder, message: 'Deal folder is no longer on the deal',
    },
  });
  expect(place).not.toHaveBeenCalled();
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
  const placements = [{ folder: folder.toLowerCase() + '/', local }];
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } }))
    .toMatchObject({ ok: true, value: { data: [{ dealId, folder, local, placed: true }] } });
  expect(placed).toEqual([{ dealId, folder, local }]);
  expect(store.get().deals[dealId].folders[0].path).toBe(folder);
});

function selectedCopy(root: string, lease: Uint8Array, annex: Uint8Array): string {
  const physical = path.join(root, 'physical');
  const child = path.join(physical, 'child');
  put(physical, 'Lease.pdf', lease);
  put(child, 'Annex.pdf', annex);
  if (process.platform === 'win32') return physical;
  const caller = path.join(root, 'caller');
  put(caller, 'link/Lease.pdf', pdf('Unselected lease'));
  mkdirSync(`${caller}/link/name`);
  symlinkSync(child, `${caller}/link\\name`, 'dir');
  return `${caller}/link\\name/..`;
}

it.each([
  ['usual root', ''],
  ['double-leading-slash root', '/'],
])('scans, locates and indexes the same selected local copy (%s)', async (_rootKind, prefix) => {
  const { store, dealId, session } = await fixture();
  const root = tmp();
  const folder = path.join(root, 'missing');
  const recorded = { path: folder, label: 'Missing room', files: 0, size: '' };
  resultValue(await store.dispatch(AddFolders, { dealId, folders: [recorded] }));
  const { docs } = nodePc(root, 'office', undefined, { folders: [folder] });
  store.services.docs = docs;
  const lease = pdf('Selected lease');
  const annex = pdf('Selected annex');
  const selected = selectedCopy(root, lease, annex);
  const local = process.platform === 'win32' ? selected : `${prefix}${selected}`;
  const preview = await session.dispatch({ name: 'ScanDealFolder', input: { paths: [local] } });
  expect(preview).toMatchObject({ ok: true, value: { data: [{ path: local, files: 2 }] } });
  const located = resultValue(await session.dispatch({
    name: 'LocateDealFolder', input: { dealId, folder, path: local },
  }));
  if (located.kind !== 'action') throw new Error('Expected located folders');
  const { candidates } = located.data as { candidates: FolderPlace[] };
  const placements = candidates.map(({ folder, local }) => ({ folder, local }));
  const placed = await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } });
  expect(placed).toMatchObject({ ok: true, value: { data: [{ dealId, folder, local, placed: true }] } });
  expect(await docs.folders(dealId)).toEqual([{ folder, local, found: true }]);
  await docs.settled(dealId);
  expect(docs.records(dealId).map(({ docId, folder, rel }) => ({ docId, folder, rel }))).toEqual([
    { docId: idOf(lease), folder, rel: 'Lease.pdf' },
    { docId: idOf(annex), folder, rel: 'child/Annex.pdf' },
  ]);
  expect(store.get().deals[dealId].folders[0].path).toBe(folder);
});

it('asks for approval before adding another deal’s room', async () => {
  const { store, dealId, session } = await fixture();
  const rooms = [{ path: 'D:/Deals/Copy of Atlas' }];
  expect(await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch' } })).toMatchObject({ ok: true });
  const birch = Object.values(store.get().deals).find(({ id }) => id !== dealId)!;
  store.services.docs.scanFolder = async () => ok({ files: 163, size: '2.1 GB' });
  store.services.docs.sameRoom = async (_paths, otherDeals) =>
    ok(otherDeals.includes(dealId) ? [{ dealId, files: 163, matched: 163 }] : []);
  const preview = await session.dispatch({ name: 'AddFolders', input: { dealId: birch.id, folders: rooms } });
  expect(preview).toMatchObject({
    ok: true, value: { kind: 'confirmation', affected: [{ id: birch.id }, { id: dealId }] },
  });
  expect(store.get().deals[birch.id].folders).toEqual([]);
  if (!preview.ok || preview.value.kind !== 'confirmation') throw new Error('Expected an approval receipt');
  expect(await session.confirm(preview.value.receipt, { kind: 'approve' }))
    .toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(store.get().deals[birch.id].folders).toMatchObject([{ ...rooms[0], files: 163, size: '2.1 GB' }]);
});

it('adds 25 typed folders in order with their scanned counts', async () => {
  const { store, dealId, session } = await fixture();
  const folders = Array.from({ length: 25 }, (_, index) => ({ path: `D:/Deals/Atlas/Room ${index + 1}` }));
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders } }))
    .toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(store.get().deals[dealId].folders).toMatchObject(folders.map((folder) => ({
    ...folder, files: 16, size: '2 MB',
  })));
});

it('distinguishes a listed folder from overlapping paths in a preview', async () => {
  const { store, dealId, session } = await fixture();
  const path = 'D:/Deals/Atlas/Contracts';
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders: [{ path }] } }))
    .toMatchObject({ ok: true });
  const paths = [path.toLowerCase() + '/', path + '/Signed', 'D:/Deals/Atlas', 'D:/Deals/Finance'];
  const result = await session.dispatch({ name: 'ScanDealFolder', input: { dealId, paths } });
  expect(result).toMatchObject({ ok: true, value: { data: [
    { path: paths[0], alreadyListed: true },
    { path: paths[1], alreadyListed: false, overlap: 'Signed is inside Contracts, already on this deal' },
    { path: paths[2], alreadyListed: false, overlap: 'Contracts, already on this deal, is inside Atlas' },
    { path: paths[3], alreadyListed: false },
  ] } });
  if (!result.ok || result.value.kind !== 'action') throw new Error('Expected a scan preview');
  const rows = result.value.data as { overlap?: string }[];
  expect(rows.map((row) => row.overlap)).toEqual([
    undefined, 'Signed is inside Contracts, already on this deal',
    'Contracts, already on this deal, is inside Atlas', undefined,
  ]);
});

it('places the other folders when one local placement fails', async () => {
  const { store, dealId, session } = await fixture();
  const placements = ['Contracts', 'Finance', 'Permits'].map((name) => ({
    folder: `D:/Deals/Atlas/${name}`, local: `E:/Rooms/Atlas/${name}`,
  }));
  const folders = placements.map(({ folder }) => ({ path: folder }));
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders } })).toMatchObject({ ok: true });
  const index = vi.spyOn(store.services.docs, 'index');
  const placed: string[] = [];
  const error = notFound('Folder moved again', placements[1].local);
  store.services.docs.placeFolders = async ([placement]) => {
    if (placement.folder === placements[1].folder) return fail(error);
    placed.push(placement.folder);
    return ok(1);
  };
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } })).toMatchObject({
    ok: true, value: { data: [
      { dealId, ...placements[0], placed: true },
      { dealId, ...placements[1], placed: false, error },
      { dealId, ...placements[2], placed: true },
    ] },
  });
  const successful = [placements[0].folder, placements[2].folder];
  expect(placed).toEqual(successful);
  await vi.waitFor(() => expect(index.mock.calls.map(([id, folders]) => ({
    id, paths: folders.map(({ path }) => path),
  }))).toEqual([{ id: dealId, paths: successful }]));
});

it('rejects duplicate placements for the same recorded folder before moving any folder', async () => {
  const { store, dealId, session } = await fixture();
  const folder = 'D:/Deals/Atlas/Contracts';
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders: [{ path: folder }] } }))
    .toMatchObject({ ok: true });
  const placed: string[] = [];
  store.services.docs.placeFolders = async (placements) => {
    placed.push(...placements.map(({ local }) => local));
    return ok(placements.length);
  };
  const placements = [
    { folder, local: 'E:/Rooms/Atlas/Contracts' },
    { folder: folder.toLowerCase() + '/', local: 'F:/Rooms/Atlas/Contracts' },
  ];
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } }))
    .toMatchObject({
      ok: false, error: { kind: 'rejected', message: `Deal folder is listed twice: ${placements[1].folder}` },
    });
  expect(placed).toEqual([]);
});

it('does not mistake the target deal for another room when adding folders', async () => {
  const { store, dealId, session } = await fixture();
  expect(await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch' } })).toMatchObject({ ok: true });
  store.services.docs.sameRoom = async (_paths, ids) =>
    ok(ids.includes(dealId) ? [{ dealId, files: 16, matched: 16 }] : []);
  const path = 'D:/Deals/Atlas/Contracts';
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders: [{ path }] } }))
    .toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(store.get().deals[dealId].folders).toMatchObject([{ path }]);
});

it('does not add folders when checking for another deal’s room fails', async () => {
  const { store, dealId, session } = await fixture();
  expect(await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch' } })).toMatchObject({ ok: true });
  const path = 'D:/Deals/Atlas/Contracts';
  const error = notFound('Room comparison failed', path);
  store.services.docs.sameRoom = async () => fail(error);
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders: [{ path }] } }))
    .toEqual({ ok: false, error });
  expect(store.get().deals[dealId].folders).toEqual([]);
});

it('lists empty folders for the selected deal without listing another deal’s folders', async () => {
  const { store, dealId, session } = await fixture();
  expect(await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch' } })).toMatchObject({ ok: true });
  const birch = Object.values(store.get().deals).find(({ id }) => id !== dealId)!;
  const top = 'D:/Deals';
  const empty = { dealId, folder: 'D:/Deals/Atlas/Empty' };
  const missing = { dealId: birch.id, folder: 'D:/Deals/Birch/Missing' };
  store.services.docs.findFolders = async () => ok({
    placed: 0, missing: 1, tops: [{ top, folders: [missing, empty] }], empty: [empty],
  });
  expect(await session.dispatch({ name: 'MissingFolders', input: { dealId } })).toEqual({
    ok: true, value: { kind: 'action', data: [{ ...empty, top, reason: 'empty', candidates: [] }] },
  });
});

it('resumes indexing when hosted RestoreFolder puts back an unfinished folder', async () => {
  const { store, dealId, session } = await fixture();
  const path = 'D:/Deals/Atlas/Contracts';
  const folder = { path, label: 'Contracts', files: 16, size: '2 MB' };
  expect(await store.dispatch(AddFolders, { dealId, folders: [folder] })).toMatchObject({ ok: true });
  expect(await store.dispatch(RemoveFolder, { dealId, path })).toMatchObject({ ok: true });
  const index = vi.spyOn(store.services.docs, 'index');
  expect(await session.dispatch({ name: 'RestoreFolder', input: { dealId, path } }))
    .toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(store.get().deals[dealId].removed).toEqual([]);
  await vi.waitFor(() => expect(index.mock.calls).toEqual([
    [dealId, [{ ...folder, indexed: 0, reviewed: 0 }]],
  ]));
});

it.each(['AddFolders', 'CreateDeal'])('%s starts indexing the scanned folder', async (name) => {
  const { store, dealId, session } = await fixture();
  const path = 'D:/Deals/Birch/Contracts';
  const folders = [{ path }];
  const input = name === 'AddFolders' ? { dealId, folders } : { name: 'Birch', folders };
  store.services.docs.scanFolder = async () => ok({ files: 16, size: '2 MB' });
  const index = vi.spyOn(store.services.docs, 'index');
  expect(await session.dispatch({ name, input })).toMatchObject({ ok: true, value: { kind: 'command' } });
  const target = name === 'AddFolders' ? dealId
    : Object.values(store.get().deals).find(({ id }) => id !== dealId)?.id;
  await vi.waitFor(() => expect(index.mock.calls).toMatchObject([
    [target, [{ path, files: 16 }]],
  ]));
});

it.each(['AddFolders', 'CreateDeal'])('%s does not save equivalent paths as two folders', async (name) => {
  const { store, dealId, session } = await fixture();
  const folders = [{ path: 'D:/Deals/Atlas/Contracts' }, { path: 'd:\\deals\\atlas\\contracts\\' }];
  const input = name === 'AddFolders' ? { dealId, folders } : { name: 'Birch', folders };
  expect(await session.dispatch({ name, input })).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  expect(Object.keys(store.get().deals)).toEqual([dealId]);
  expect(store.get().deals[dealId].folders).toEqual([]);
});

it('refuses to locate a path not reported missing or empty', async () => {
  const { store, dealId, session } = await fixture();
  const folder = 'D:/Deals/Atlas/Contracts';
  store.services.docs.findFolders = async () => ok({ placed: 0, missing: 0, tops: [] });
  const locate = vi.spyOn(store.services.docs, 'locateTop');
  expect(await session.dispatch({ name: 'LocateDealFolder', input: { dealId, folder, path: 'E:/Rooms/Atlas' } }))
    .toMatchObject({ ok: false, error: { kind: 'notFound', recordId: folder } });
  expect(locate).not.toHaveBeenCalled();
});

it('looks for missing folders again after placing one, so the Overview and notice follow', async () => {
  const { store, dealId, session } = await fixture();
  const folder = 'D:/Deals/Atlas/Contracts';
  expect(await session.dispatch({ name: 'AddFolders', input: { dealId, folders: [{ path: folder }] } }))
    .toMatchObject({ ok: true });
  const missing = { placed: 0, missing: 1, tops: [{ top: 'D:/Deals', folders: [{ dealId, folder }] }] };
  store.activity({ missingFolders: missing });
  store.services.docs.placeFolders = async (placements) => ok(placements.length);
  const find = vi.spyOn(store.services.docs, 'findFolders').mockResolvedValue(ok({ placed: 1, missing: 0, tops: [] }));
  const placements = [{ folder, local: 'E:/Rooms/Atlas/Contracts' }];
  expect(await session.dispatch({ name: 'UseLocatedFolders', input: { dealId, placements } }))
    .toMatchObject({ ok: true });
  expect(find).toHaveBeenCalledOnce();
  expect(store.get().activity.missingFolders).toBeNull();
});

it('refuses to create a deal with a folder and one inside it', async () => {
  const { store, dealId, session } = await fixture();
  const folders = [{ path: 'D:/Atlas' }, { path: 'D:/Atlas/Contracts' }];
  expect(await session.dispatch({ name: 'CreateDeal', input: { name: 'Birch', folders } }))
    .toMatchObject({ ok: false, error: { kind: 'rejected' } });
  expect(Object.keys(store.get().deals)).toEqual([dealId]);
});
