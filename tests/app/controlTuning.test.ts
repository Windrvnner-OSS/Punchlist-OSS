import { expect, it, vi } from 'vitest';
import { AttachmentRecovery } from '../../src/app/attachmentRecovery';
import { CreateDeal } from '../../src/app/commands/deals';
import { keepUnseen } from '../../src/app/recovered';
import type { Operation } from '../../src/domain/model';
import { gate } from '../fixtures/gate';
import { fail, ok, resultValue } from '../../src/domain/result';
import { make } from './dealKit';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      limits: { ...actual.control.limits, undoKept: 2, journalSlack: 1 },
      timings: {
        ...actual.control.timings,
        attachmentGrace: 40, attachmentRetry: 25, bootRetry: 20, recoveredDealRetry: 35, draftGiveUp: 40,
      },
    },
  };
});

it('ends attachment grace at the configured time without abandoning the carry', async () => {
  const carryAttached = vi.fn()
    .mockResolvedValueOnce(ok({ written: 0, unresolved: 1 }))
    .mockResolvedValueOnce(ok({ written: 0, unresolved: 1 }))
    .mockResolvedValue(ok({ written: 1, unresolved: 0 }));
  const { store } = make({ docs: { carryAttached } });
  await store.boot();
  vi.useFakeTimers();
  const recovery = new AttachmentRecovery(store);
  try {
    await recovery.queue('source', 'copy');
    await vi.advanceTimersByTimeAsync(39);
    expect(recovery.waiting('copy')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(recovery.waiting('copy')).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(carryAttached).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(25);
    expect(carryAttached).toHaveBeenCalledTimes(3);
  } finally {
    recovery.stop();
    vi.useRealTimers();
    await store.quiesce();
  }
});

it('retries an unresolved carry at the configured interval', async () => {
  const carryAttached = vi.fn()
    .mockResolvedValueOnce(ok({ written: 0, unresolved: 1 }))
    .mockResolvedValue(ok({ written: 1, unresolved: 0 }));
  const { store } = make({ docs: { carryAttached } });
  await store.boot();
  vi.useFakeTimers();
  const recovery = new AttachmentRecovery(store);
  try {
    await recovery.queue('source', 'copy');
    await vi.advanceTimersByTimeAsync(24);
    expect(carryAttached).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(carryAttached).toHaveBeenCalledTimes(2);
    expect(recovery.waiting('copy')).toBe(false);
  } finally {
    recovery.stop();
    vi.useRealTimers();
    await store.quiesce();
  }
});

it('crosses configured slack without dropping protected ops', async () => {
  const { store, repo } = make();
  try {
    await store.boot();
    resultValue(await store.dispatch(CreateDeal, { name: 'Credit', folders: [] }));
    const { deals, ops } = store.get();
    const [dealId] = Object.keys(deals);
    const [settled] = Object.values(ops);
    const pending: Operation = { ...settled, id: 'op_pending', state: 'pending' };
    const interrupted: Operation = { ...settled, id: 'op_interrupted', state: 'interrupted' };
    const lastImport: Operation = {
      ...settled,
      id: 'op_import',
      command: 'ImportQuestions',
      input: { dealId },
      results: { credit: { rev: 1 } },
      inverse: { command: 'RevertImport', input: { dealId } },
    };
    const protectedOps = { [pending.id]: pending, [interrupted.id]: interrupted, [lastImport.id]: lastImport };
    store['set']({ ...store.get(), ops: protectedOps });
    const writes = vi.spyOn(repo, 'transaction');
    await store['pruneJournal']();
    expect(writes).not.toHaveBeenCalled();
    store['set']({ ...store.get(), ops: { ...protectedOps, [settled.id]: settled } });
    await store['pruneJournal']();
    expect(writes).toHaveBeenCalledWith({
      writes: [], deletes: [{ kind: 'op', id: settled.id, expectedRev: null }],
    });
    expect(store.get().ops).toEqual(protectedOps);
  } finally {
    await store.quiesce();
    vi.restoreAllMocks();
  }
});

it('does not expire the observed draft while its deal is unloaded', async () => {
  const { store } = make();
  try {
    await store.boot();
    const dealId = 'unloaded';
    const opId = 'remote-draft';
    const key = `draftsSeen:${dealId}`;
    const firstSeen = { [opId]: 1 };
    store.services.local.write(key, firstSeen);
    expect(store['otherPcDraftWaits'](dealId, [opId])).toEqual(new Map([[opId, 40]]));
    expect(store.services.local.read(key)).toEqual(firstSeen);
  } finally {
    await store.quiesce();
  }
});

it.each(['offline probe', 'refused deal read'])('uses the configured boot retry for %s', async (path) => {
  const { store, repo } = make();
  const finish = gate<void>();
  const refusal = 'Startup read refused with its original detail';
  let reads = 0;
  const session = store.services.session;
  session.load = async () => session.offline();
  if (path === 'offline probe') {
    const load = session.load.bind(session);
    session.load = async () => {
      if (++reads === 1) return fail({ kind: 'unreachable', message: refusal });
      await finish.promise;
      return load();
    };
  } else {
    const list = repo.list.bind(repo);
    vi.spyOn(repo, 'list').mockImplementation(async (kind, dealId) => {
      if (kind === 'deal') {
        if (++reads === 1) return fail({ kind: 'failed', message: refusal });
        await finish.promise;
      }
      return list(kind, dealId);
    });
  }
  vi.useFakeTimers();
  try {
    await store.boot();
    const visibleError = () => path === 'offline probe' ? store.get().net.modelWhy : store.get().boot.error;
    expect(visibleError()).toBe(refusal);
    await vi.advanceTimersByTimeAsync(19);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toBe(2);
    const probe = store.probeOnce();
    expect(reads).toBe(2);
    expect(visibleError()).toBe(refusal);
    finish.resolve();
    await probe;
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get().boot.stage).toBe('ready');
    expect(visibleError()).toBeUndefined();
  } finally {
    finish.resolve();
    vi.useRealTimers();
    await store.quiesce();
    vi.restoreAllMocks();
  }
});

it('retries recovered deals only after the configured interval', async () => {
  const { store, repo } = make();
  await store.boot();
  const at = '2026-11-03T00:00:00.000Z';
  const unseen = [{ dealId: 'source', name: 'Credit', by: 'other', from: 'office', at, changes: 1 }];
  const recover = vi.fn(async () => ok({ dealId: 'copy', ids: { original: 'copied' } }));
  store.services.repo = Object.assign(repo, { recover });
  const load = vi.spyOn(store, 'loadConversations')
    .mockResolvedValueOnce(fail({ kind: 'failed', message: 'History is still syncing' }))
    .mockResolvedValue(ok(undefined));
  const tookCopy = vi.spyOn(store, 'tookCopy').mockResolvedValue(undefined);
  vi.spyOn(store, 'refreshSync').mockImplementation(() => keepUnseen(store, unseen));
  vi.useFakeTimers();
  try {
    await keepUnseen(store, unseen);
    expect(recover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(34);
    await keepUnseen(store, unseen);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(tookCopy).toHaveBeenCalledWith('source', 'copy', { original: 'copied' });
  } finally {
    vi.useRealTimers();
    await store.quiesce();
    vi.restoreAllMocks();
  }
});
