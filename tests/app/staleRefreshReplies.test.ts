// @vitest-environment node
// #372: an older progress or checklist reply that arrives after a newer one never overwrites it.
// Each model call is held; the newer call is released first, then the older.
import { expect, it } from 'vitest';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { fail, ok } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { disk, memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { deferred } from '../fixtures/deferred';
import { clock, ids } from './findingsFixtures';

async function held() {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const base = mockAi(opts, repo);
  const progressGates: ReturnType<typeof deferred<unknown>>[] = [];
  const checklistGates: ReturnType<typeof deferred<unknown>>[] = [];
  const ai = {
    ...base,
    progress: async () => {
      const gate = deferred<unknown>();
      progressGates.push(gate);
      return (await gate.promise) as never;
    },
    checklist: async () => {
      const gate = deferred<unknown>();
      checklistGates.push(gate);
      return (await gate.promise) as never;
    },
  };
  const store = new Store({
    repo, ai, docs: mockDocuments(opts), fs: {}, sheets: csvCodec, session: mockSession(opts),
    local: new MemoryLocal(), clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
  const dealId = Object.values(store.get().deals)[0].id;
  await store.loadDeal(dealId);
  // loading may already have asked: answer those, let them land, and start counting from here
  await new Promise((r) => setTimeout(r, 30));
  const realProgress = await base.progress!(dealId);
  for (const g of progressGates.splice(0)) g.resolve(realProgress);
  for (const g of checklistGates.splice(0)) g.resolve(ok([]));
  await new Promise((r) => setTimeout(r, 30));
  progressGates.length = 0;
  checklistGates.length = 0;
  return { store, dealId, progressGates, checklistGates, base, repo };
}
const spin = () => new Promise((r) => setTimeout(r, 20));

it('#372 progress: a late older reply does not replace the newer progress', async () => {
  const h = await held();
  const older = h.store.refreshProgress(h.dealId);
  const newer = h.store.refreshProgress(h.dealId);
  await spin();
  expect(h.progressGates.length).toBe(2);
  const real = (await h.base.progress!(h.dealId));
  if (!real.ok) throw new Error('stand-in progress');
  h.progressGates[1].resolve(ok({ ...real.value, marker: 'newer' }));
  await newer;
  h.progressGates[0].resolve(ok({ ...real.value, marker: 'older' }));
  await older;
  expect((h.store.get().progress[h.dealId] as { marker?: string }).marker, 'the latest request wins').toBe('newer');
});

it('#372 checklist: a late older reply does not replace the newer checklist', async () => {
  const h = await held();
  const older = h.store.refreshChecklist(h.dealId);
  const newer = h.store.refreshChecklist(h.dealId, true);
  await spin();
  expect(h.checklistGates.length).toBe(2);
  const need = 'Provide the signed reserve agreement';
  const row = { id: 'i1', text: 'Reserve agreement', result: 'gap' as const, docs: [], need };
  h.checklistGates[1].resolve(ok([row]));
  await newer;
  h.checklistGates[0].resolve(ok([]));
  await older;
  expect(h.store.get().checklists[h.dealId]).toEqual([row]);
});

it('#372 checklist: a late older FAILURE does not replace a newer success', async () => {
  const h = await held();
  const older = h.store.refreshChecklist(h.dealId);
  const newer = h.store.refreshChecklist(h.dealId, true);
  await spin();
  const row = { id: 'i1', text: 'Reserve agreement', result: 'gap' as const, docs: [], need: 'x' };
  h.checklistGates[1].resolve(ok([row]));
  await newer;
  h.checklistGates[0].resolve(fail({ kind: 'failed', message: 'late failure' }));
  await older;
  expect(h.store.get().checklists[h.dealId]).toEqual([row]);
  expect(h.store.get().checklistFailures[h.dealId]).toBeUndefined();
});

it('#372 isolation control: a late reply for deal A does not touch deal B', async () => {
  const h = await held();
  const a = h.store.refreshProgress(h.dealId);
  await spin();
  const real = await h.base.progress!(h.dealId);
  if (!real.ok) throw new Error('stand-in progress');
  h.progressGates[0].resolve(ok({ ...real.value, marker: 'A' }));
  await a;
  expect(h.store.get().progress['d_other']).toBeUndefined();
});
