// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { pc } from './pcs';

/** Birch (North Capital) and Cedar (South Capital) exist; the new folders hold part of Birch's data room. */
async function fixture() {
  const { store } = pc('Duplicate overlap', 'reviewer');
  await store.boot();
  const session = createCatalogSession(store);
  const create = async (name: string, counterparty: string) => {
    const input = { name, counterparty, technology: 'Solar PV', folders: [] };
    const made = await session.dispatch({ name: 'CreateDeal', input });
    expect(made).toMatchObject({ ok: true, value: { kind: 'command' } });
    return Object.values(store.get().deals).find((deal) => deal.name === `Project ${name}`)!.id;
  };
  const birch = await create('Birch', 'North Capital');
  const cedar = await create('Cedar', 'South Capital');
  store.services.docs.scanFolder = async () => ok({ files: 163, size: '2.1 GB' });
  store.services.docs.sameRoom = async () => ok([]);
  const overlap = vi.fn(async () => ok({ dealId: birch, files: 163, matched: 3, documents: 10 }));
  store.services.docs.roomOverlap = overlap;
  return { store, session, birch, cedar, overlap };
}

const folders = [{ path: 'D:/Deals/Birch 2' }];

it('shows how many documents a partly overlapping room shares once the name and counterparty match', async () => {
  const { session, birch, overlap } = await fixture();
  const preview = await session.dispatch({
    name: 'CreateDeal', input: {
      name: 'Birch', counterparty: 'North Capital', product: 'Merchant', sector: 'Energy', technology: 'Wind', folders,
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
  const { store, session, birch } = await fixture();
  store.services.docs.roomOverlap = async () => ok({ dealId: birch, files: 163, matched: 0, documents: 10 });
  const preview = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', counterparty: 'North Capital', folders },
  });
  expect(preview).toMatchObject({ ok: true, value: { impact: { twin: {
    documentsMatched: 0, documentsInExistingRoom: 10, documentsInNewFolders: 163,
  } } } });
});

it('reports the count as not compared when no folders were given', async () => {
  const { session, overlap } = await fixture();
  const preview = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', counterparty: 'North Capital', folders: [] },
  });
  expect(preview).toMatchObject({ ok: true, value: { impact: { twin: {
    documentsMatched: null, documentsInExistingRoom: null, documentsInNewFolders: null,
  } } } });
  expect(overlap).not.toHaveBeenCalled();
});

it('shows the deal whose whole room the folders hold, not the named deal, when the two compete', async () => {
  const { store, session, birch, cedar, overlap } = await fixture();
  store.services.docs.sameRoom = async () => ok([{ dealId: cedar, files: 163, matched: 163 }]);
  const preview = resultValue(await session.dispatch({
    name: 'CreateDeal', input: { name: 'Birch', counterparty: 'North Capital', folders },
  }));
  expect(preview).toMatchObject({ kind: 'confirmation', affected: [{ id: cedar }], impact: { twin: {
    counterparty: 'South Capital', documentsMatched: 163, documentsInExistingRoom: 163,
  } } });
  expect(preview.kind === 'confirmation' && preview.affected.map(({ id }) => id)).not.toContain(birch);
  expect(overlap).not.toHaveBeenCalled();
});

it('does not ask about a deal only because a few of its documents are in the new folders', async () => {
  const { session, overlap } = await fixture();
  const created = await session.dispatch({
    name: 'CreateDeal', input: { name: 'Dune', counterparty: 'East Capital', folders },
  });
  expect(created).toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(overlap).not.toHaveBeenCalled();
});

it('neither previews nor asks about a partly overlapping room when folders are added or scanned', async () => {
  const { session, cedar, overlap } = await fixture();
  const added = await session.dispatch({ name: 'AddFolders', input: { dealId: cedar, folders } });
  expect(added).toMatchObject({ ok: true, value: { kind: 'command' } });
  const scanned = resultValue(await session.dispatch({
    name: 'ScanDealFolder', input: { dealId: cedar, paths: ['D:/Deals/Birch 2'] },
  }));
  expect(JSON.stringify(scanned)).not.toContain('twin');
  expect(overlap).not.toHaveBeenCalled();
});
