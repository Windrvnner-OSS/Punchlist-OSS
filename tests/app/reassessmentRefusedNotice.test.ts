// #556: Update from documents says it did not write when the write is refused: (a) the finding got two versions,
// (b) another PC wrote just before the reply, (c) the finding was deleted meanwhile.
import { expect, it } from 'vitest';
import { expectOk } from '../expectOk';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding, DeleteFinding, EditFinding } from '../../src/app/commands/findings';
import { reassess } from '../../src/app/findings';
import { Store } from '../../src/app/store';
import type { Finding } from '../../src/domain/model';
import { ok } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { disk, memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { clock, ids } from './findingsFixtures';

const WHO = { by: 'sroe', from: 'PC B', at: '2026-11-09T23:14:00.000Z' };

async function held() {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ai = {
    ...mockAi(opts, repo),
    reassess: async () => {
      await gate;
      return ok({ body: ['New detail from documents.'], sources: [] });
    },
  };
  const store = new Store({
    repo, ai, docs: mockDocuments(opts), fs: {}, sheets: csvCodec, session: mockSession(opts),
    local: new MemoryLocal(), clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(store.get().deals)[0].id;
  await store.loadDeal(dealId);
  await store.dispatch(CreateFinding, {
    dealId, title: 'Liability cap', workstream: 'Legal', body: ['The cap is not stated.'], origin: 'chat',
  }, { quiet: true });
  const findingId = Object.values(store.get().findings)[0].id;
  const running = reassess(store, dealId, findingId);
  await new Promise((r) => setTimeout(r, 20));
  return { store, repo, dealId, findingId, release, running, toasts: () => store.get().ui.toasts.map((t) => t.text) };
}

async function finish(h: Awaited<ReturnType<typeof held>>) {
  h.release();
  await h.running;
  await new Promise((r) => setTimeout(r, 100));
  await h.store.settled?.('');
}

it('a finding gets two versions while the update runs: the update says it did not write', async () => {
  const h = await held();
  const cur = h.repo.peek('finding', h.findingId)!.envelope.data as Finding;
  // this PC edits the title; another PC (unaware) edits it too -> two versions
  const mine = await h.store.dispatch(EditFinding, {
    dealId: h.dealId, findingId: h.findingId, title: 'Liability cap (mine)',
    body: ['The cap is not stated.'], workstream: 'Legal',
  } as never, { quiet: true });
  expectOk(mine);
  expect(h.repo.peer.edit('finding', h.findingId, { ...cur, title: 'Liability cap (theirs)' }, WHO)).toBe('conflict');
  await h.store.refreshSync();
  expect(Object.keys(h.store.get().conflicts)).toContain(h.findingId);
  await finish(h);
  expect(h.store.get().findings[h.findingId].body).toEqual(['The cap is not stated.']); // nothing written
  expect(h.toasts().some((t) => /not updated/i.test(t)), `notices: ${JSON.stringify(h.toasts())}`).toBe(true);
});

it('another PC wrote the finding just before the reply landed: the update says it did not write', async () => {
  const h = await held();
  const cur = h.repo.peek('finding', h.findingId)!.envelope.data as Finding;
  const renamed = { ...cur, title: 'Liability cap (renamed elsewhere)', updatedAt: clock.now() };
  h.repo.peer.change('finding', h.findingId, renamed, WHO);
  await finish(h);
  expect(h.store.get().findings[h.findingId].body).not.toEqual(['New detail from documents.']);
  expect(h.toasts().some((t) => /not updated/i.test(t)), `notices: ${JSON.stringify(h.toasts())}`).toBe(true);
});

it('finding deleted while the update runs: the update says it did not write', async () => {
  const h = await held();
  const del = await h.store.dispatch(DeleteFinding, { dealId: h.dealId, findingId: h.findingId }, {
    quiet: true, confirmed: true,
  } as never);
  expectOk(del);
  expect(h.store.get().findings[h.findingId]).toBeUndefined();
  await finish(h);
  expect(h.toasts().some((t) => /not updated/i.test(t)), `notices: ${JSON.stringify(h.toasts())}`).toBe(true);
});

it('control: a finding closed while the update runs is reported', async () => {
  const { SetFindingStatus } = await import('../../src/app/commands/findings');
  const h = await held();
  const r = await h.store.dispatch(SetFindingStatus, {
    dealId: h.dealId, findingId: h.findingId, status: 'closed', note: 'done',
  } as never, { quiet: true });
  expectOk(r);
  await finish(h);
  expect(h.toasts().some((t) => /closed meanwhile/i.test(t)), `notices: ${JSON.stringify(h.toasts())}`).toBe(true);
});
