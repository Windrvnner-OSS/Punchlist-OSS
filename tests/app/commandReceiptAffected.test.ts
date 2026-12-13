// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { CreateFinding, DeleteFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { affectedOf } from '../../src/app/command';
import { resultValue } from '../../src/domain/result';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { processTimeout, seed } from '../host/hostLifecycleHarness';

test('a committed receipt names each record it wrote or removed with its new revision', async () => {
  let dealId = '';
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const created = resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const findingId = created.created!.id;
    const stored = store.get().findings[findingId];
    expect(created.affected).toEqual([{ kind: 'finding', id: findingId, rev: stored.rev }]);
    const deleted = resultValue(await store.dispatch(DeleteFinding, { dealId, findingId }));
    expect(deleted.affected).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'finding', id: findingId, removed: true }),
      expect.objectContaining({ kind: 'tombstone', id: findingId, rev: expect.any(Number) }),
    ]));
  }, async (options) => { ({ dealId } = await seed(options)); });
}, processTimeout);

test('a recorded operation lists its written and removed records for a recovered receipt', () => {
  expect(affectedOf({ 'finding/f_1': null, 'tombstone/f_1': { rev: 2, at: 'x' }, 'deal/d_1': {} })).toEqual([
    { kind: 'finding', id: 'f_1', rev: null, removed: true },
    { kind: 'tombstone', id: 'f_1', rev: 2 },
    { kind: 'deal', id: 'd_1', rev: null },
  ]);
  expect(affectedOf(undefined)).toEqual([]);
});

test('a command that changes nothing returns an empty affected list', async () => {
  let dealId = '';
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const created = resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Finding', workstream: 'Legal' }));
    const input = { dealId, findingId: created.created!.id, status: store.get().findings[created.created!.id].status };
    expect(resultValue(await store.dispatch(SetFindingStatus, input))).toMatchObject({ unchanged: true, affected: [] });
  }, async (options) => { ({ dealId } = await seed(options)); });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
