// @vitest-environment node
// Editing the control file's `limits.recordTries` and `timings.recordWait` changes how often a finished folder look
// writes its counts to the deal again after the write was refused.
import { expect, it, vi } from 'vitest';
import { freshen } from '../../src/app/folderWatch';
import type { Store } from '../../src/app/store';

const setting = vi.hoisted(() => ({ tries: 3, wait: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get recordTries() { return setting.tries; } };
  const timings = { ...actual.control.timings, get recordWait() { return setting.wait; } };
  return { ...actual, control: { ...actual.control, limits, timings } };
});

/** a deal whose folder has 5 files indexed while the look finds 9, and whose writes another PC always wins */
function refusedWrites() {
  const folder = { path: 'vdr', files: 5, size: 50, indexed: 5, reviewed: 5 };
  const dispatch = vi.fn(async () => ({ ok: false }));
  const store = {
    get: () => ({ deals: { d1: { id: 'd1', stage: 'ready', folders: [folder], log: [] } }, ui: {} }),
    services: { docs: {
      freshen: async () => ({ ok: true, value: 'running' }),
      poll: async () => ({ ok: true, value: { done: true, folders: [{ ...folder, files: 9, indexed: 9 }], log: [] } }),
    } },
    dispatch, forgetDrafts: () => undefined, refreshProgress: async () => undefined,
  } as unknown as Store;
  return { store, dispatch };
}

it.each([1, 3, 7])('tries the write %i times', async (tries) => {
  setting.tries = tries;
  const { store, dispatch } = refusedWrites();
  await freshen(store, 'd1');
  expect(dispatch).toHaveBeenCalledTimes(tries);
});

it('rests the set time between tries', async () => {
  setting.tries = 2;
  setting.wait = 150;
  const { store } = refusedWrites();
  const started = Date.now();
  await freshen(store, 'd1');
  expect(Date.now() - started).toBeGreaterThanOrEqual(300 - 20);
  setting.wait = 1;
});
