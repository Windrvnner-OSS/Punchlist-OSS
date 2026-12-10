import { expect, it, vi } from 'vitest';
import { AttachmentRecovery } from '../../src/app/attachmentRecovery';
import { CreateDeal } from '../../src/app/commands/deals';
import { ok, resultValue } from '../../src/domain/result';
import { make } from './dealKit';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      limits: { ...actual.control.limits, undoKept: 1, journalSlack: 1 },
      timings: { ...actual.control.timings, attachmentGrace: 100, attachmentRetry: 50 },
    },
  };
});

it('ends attachment grace at the configured time without abandoning the carry', async () => {
  const carryAttached = vi.fn(async () => ok({ written: 0, unresolved: 1 }));
  const { store } = make({ docs: { carryAttached } });
  await store.boot();
  vi.useFakeTimers();
  const recovery = new AttachmentRecovery(store);
  try {
    await recovery.queue('source', 'copy');
    await vi.advanceTimersByTimeAsync(99);
    expect(recovery.waiting('copy')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(recovery.waiting('copy')).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(carryAttached).toHaveBeenCalledTimes(4);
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
    await vi.advanceTimersByTimeAsync(49);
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

it('prunes settled journal entries only after exceeding the configured slack', async () => {
  const { store, repo } = make();
  try {
    await store.boot();
    for (const name of ['Credit', 'Lease']) {
      resultValue(await store.dispatch(CreateDeal, { name, folders: [] }));
    }
    expect(resultValue(await repo.list('op', '_'))).toHaveLength(2);
    resultValue(await store.dispatch(CreateDeal, { name: 'Security', folders: [] }));
    await expect.poll(async () => resultValue(await repo.list('op', '_'))).toHaveLength(1);
    expect(Object.values(store.get().deals).map(({ name }) => name)).toEqual([
      'Project Credit', 'Project Lease', 'Project Security',
    ]);
  } finally {
    await store.quiesce();
  }
});
