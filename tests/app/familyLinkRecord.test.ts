// @vitest-environment node
import { afterEach, expect, it } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { Store } from '../../src/app/store';
import { bridged } from '../../src/shell/bridge';
import { DeleteDeal } from '../../src/app/commands/deals';
import { serve } from '../../src/desktop/host';
import { resultValue } from '../../src/domain/result';
import { disk, ELSEWHERE } from '../adapters/memRepo';
import { recoveryApp, recoveryDeal } from './recoveryKit';

const kind = 'familyLink' as const;
const at = ELSEWHERE.at;
const apps: ReturnType<typeof recoveryApp>[] = [];

function copyFiles(source: ReturnType<typeof disk>['shared']) {
  const copy = disk().shared;
  copy.files = new Map(source.files);
  return copy;
}

function appOn(saved?: ReturnType<typeof recoveryApp>['saved']) {
  const app = recoveryApp(saved);
  apps.push(app);
  return app;
}

afterEach(() => {
  for (const app of apps.splice(0)) app.store.dispose();
});

async function dealWithLinks() {
  const app = appOn();
  const dealId = await recoveryDeal(app);
  const links = Array.from({ length: 2_000 }, (_, index) => {
    const docId = `doc_${index}`;
    return {
      id: `fl_${dealId}_${docId}`, docId, dealId, rev: 0, createdAt: at, updatedAt: at,
      mode: 'linked', family: `doc_${index - index % 16}`, current: false,
    };
  });
  const writes = links.map((data) => ({ kind, id: data.id, data, expectedRev: null }));
  const add = links.map(({ id }) => ({ kind, id }));
  expect(await app.repo.transaction({ writes, index: { dealId, add } })).toMatchObject({ ok: true });
  return { app, dealId, links };
}

it("loads a deal's links into state at start-up", async () => {
  const { app, dealId, links } = await dealWithLinks();
  const restarted = appOn(app.saved);
  await restarted.store.boot();
  await restarted.store.loadDeal(dealId, { gaps: false });
  expect(Object.values(restarted.store.get().familyLinks ?? {})).toHaveLength(2_000);
  expect(restarted.store.get().familyLinks[links[0].id]).toMatchObject({ ...links[0], rev: 1 });
});

it("goes to the clash path when two PCs write one document's link, and the CLI resolves it", async () => {
  const { app, dealId, links: [link] } = await dealWithLinks();
  app.repo.peer.edit(kind, link.id, { ...link, mode: 'alone', family: null }, ELSEWHERE);
  expect(await app.repo.sync()).toMatchObject({ ok: true, value: { clashes: [{ kind, id: link.id, dealId }] } });
  const reopened = appOn(app.saved);
  await reopened.store.boot();
  await reopened.store.loadDeal(dealId, { gaps: false });
  const conflict = reopened.store.get().familyLinkConflicts[link.id];
  expect(conflict?.kind).toBe('familyLink');
  const keep = conflict.versions.find((version) => version.from === ELSEWHERE.from)!.id;
  const resolve = CATALOG.find((entry) => entry.name === 'ResolveConflict')!;
  expect('plan' in resolve && await reopened.store.dispatch(resolve, { dealId, recordId: link.id, keep }))
    .toMatchObject({ ok: true });
  expect(reopened.store.get().familyLinks[link.id]).toMatchObject({ mode: 'alone', family: null });
  expect(resultValue(await reopened.repo.audit(link.id))).toHaveLength(1);
  const typedName = reopened.store.get().deals[dealId].name;
  expect(await reopened.store.dispatch(DeleteDeal, { dealId, typedName })).toMatchObject({ ok: true });
  expect(resultValue(await reopened.repo.audit(link.id))).toHaveLength(0);
});

it('is removed with its deal and kept in a recovered copy under new record ids and the same document ids', async () => {
  const { app, dealId, links } = await dealWithLinks();
  const deal = app.store.get().deals[dealId];
  const deletingPC = appOn({ ...disk(), shared: copyFiles(app.saved.shared) });
  await deletingPC.store.boot();
  await deletingPC.store.loadDeal(dealId, { gaps: false });

  const last = links.at(-1)!;
  expect(await app.repo.transaction({
    writes: [{ kind, id: last.id, expectedRev: 1, data: { ...last, current: true } }],
  })).toMatchObject({ ok: true });

  expect(await deletingPC.store.dispatch(DeleteDeal, { dealId, typedName: deal.name })).toMatchObject({ ok: true });
  expect(Object.values(deletingPC.store.get().familyLinks)).toHaveLength(0);
  for (const [name, contents] of deletingPC.saved.shared.files) {
    if (contents.length > app.saved.shared.size(name)) app.saved.shared.write(name, contents);
  }
  const recovered = resultValue(await app.repo.recover(dealId, { name: 'Recovered deal', person: 'Tester' }));
  expect(resultValue(await app.repo.list(kind, dealId))).toHaveLength(0);
  const copied = resultValue(await app.repo.list(kind, recovered.dealId));
  expect(copied).toHaveLength(2_000);
  expect(copied.find((record) => record.id === `fl_${recovered.dealId}_doc_0`)?.envelope.data).toMatchObject({
    dealId: recovered.dealId, docId: 'doc_0', family: 'doc_0',
  });
  const lastCopy = copied.find((record) => record.id === `fl_${recovered.dealId}_${last.docId}`);
  expect(lastCopy?.envelope.data).toMatchObject({ current: true });
  expect(lastCopy?.conflict).toBeUndefined();
});

it('reaches the host view', async () => {
  const { app, dealId } = await dealWithLinks();
  const host = serve({ repo: app.repo });
  const remote = bridged({
    describe: async () => host.describe(),
    call: async (service, method, args) => structuredClone(await host.call(service, method, args)),
    on: () => () => undefined,
    pathFor: () => '',
    persist: host.persist,
  }, host.describe());
  const window = new Store({ ...app.store.services, repo: remote.repo });
  try {
    await window.boot();
    await window.loadDeal(dealId, { gaps: false });
    expect(Object.values(window.get().familyLinks ?? {})).toHaveLength(2_000);
  } finally {
    window.dispose();
  }
});
