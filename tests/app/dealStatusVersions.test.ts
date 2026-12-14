// @vitest-environment node
// #196: a finding or question in two versions shows in the deal's status, not only in `conflicts`.
import { expect, it } from 'vitest';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { DealStatus } from '../../src/app/actions/readStatus';
import { Conflicts } from '../../src/app/actions/readRecordVersions';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { Store } from '../../src/app/store';
import type { Finding } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { disk, memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { clock, ids } from './findingsFixtures';

const WHO = { by: 'sroe', from: 'PC B', at: '2026-11-09T23:14:00.000Z' };

async function dealWithTwoVersions(makeConflict: boolean) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const store = new Store({
    repo, ai: mockAi(opts, repo), docs: mockDocuments(opts), fs: {}, sheets: csvCodec,
    session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
  const dealId = Object.values(store.get().deals)[0].id;
  await store.loadDeal(dealId);
  await store.dispatch(CreateFinding, {
    dealId, title: 'Liability cap', workstream: 'Legal', body: ['The cap is not stated.'], origin: 'chat',
  }, { quiet: true });
  const findingId = Object.values(store.get().findings)[0].id;
  if (makeConflict) {
    const cur = repo.peek('finding', findingId)!.envelope.data as Finding;
    resultValue(await store.dispatch(EditFinding, {
      dealId, findingId, title: 'Liability cap (mine)', body: ['The cap is not stated.'], workstream: 'Legal',
    } as never, { quiet: true }));
    expect(repo.peer.edit('finding', findingId, { ...cur, title: 'Liability cap (theirs)' }, WHO)).toBe('conflict');
    await store.refreshSync();
  }
  return { store, dealId, findingId };
}

it('DealStatus names the finding that is in two versions', async () => {
  const { store, dealId, findingId } = await dealWithTwoVersions(true);
  expect(Object.keys(store.get().conflicts)).toContain(findingId);
  const listed = resultValue(await Conflicts.run(store, Conflicts.input.parse({ deal: dealId, kind: 'finding' })));
  expect(listed.items.length).toBeGreaterThan(0);
  const status = resultValue(await DealStatus.run(store, { deal: dealId })) as Record<string, unknown>;
  expect(status.competingVersions).toEqual({ findings: [findingId], questions: [] });
});

it('control: without a conflict the status lists no competing versions', async () => {
  const { store, dealId } = await dealWithTwoVersions(false);
  const status = resultValue(await DealStatus.run(store, { deal: dealId })) as Record<string, unknown>;
  expect(status.competingVersions).toEqual({ findings: [], questions: [] });
});
