// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { CreateFinding, DeleteFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { prepareTargetReceipt, settledTarget } from '../../src/app/applyTarget';
import { affectedOf, type Plan } from '../../src/app/command';
import type { Operation } from '../../src/domain/model';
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

test('an operation whose Undo records no results still records what it wrote', () => {
  const plan = {
    undoesSafely: true,
    upserts: [{ kind: 'finding', record: { id: 'f_1' }, expectedRev: 1 }],
    removes: [{ kind: 'finding', id: 'f_2', rev: 3 }],
  } as unknown as Plan;
  const op = { id: 'op_1', command: 'RemoveIssuesList', input: {} } as unknown as Operation;
  const settled = settledTarget(plan, { f_1: 4 }, op, '2026-12-13T00:00:00.000Z');
  expect(settled.results).toEqual({});
  expect(settled.affected).toEqual([
    { kind: 'finding', id: 'f_2', rev: null, removed: true },
    { kind: 'finding', id: 'f_1', rev: 4 },
  ]);
});

test('the first durable receipt of a Q&A import already names the records it wrote', () => {
  const plan = {
    upserts: [{ kind: 'question', record: { id: 'q_1' }, expectedRev: null }], removes: [], audit: [],
  } as unknown as Plan;
  const op = {
    id: 'op_1', command: 'ImportQuestions', input: {}, idempotencyKey: 'qa-import:one',
  } as unknown as Operation;
  const { tx } = prepareTargetReceipt(plan, op, '2026-12-13T00:00:00.000Z', 'actor', 1, () => ({}), () => 'now');
  const saved = tx.writes.find((write) => write.id === 'op_1')?.data as Operation;
  expect(saved.affected).toEqual([{ kind: 'question', id: 'q_1', rev: null }]);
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
