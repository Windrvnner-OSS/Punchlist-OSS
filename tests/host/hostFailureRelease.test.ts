// @vitest-environment node
// A start that fails after the host owns its endpoint releases it inside the host's stop bound (the lifecycle owner).
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { markStarting } from '../../src/host/hostLog';
import { releaseAfterFailure } from '../../src/host/hostFailureRelease';

const scratch = () => mkdtempSync(path.join(tmpdir(), 'punchlist-release-'));
const events: Array<[string, unknown]> = [];
const log = { event: (name: string, detail?: Record<string, unknown>) => { events.push([name, detail]); } };

it('arms the stop deadline before it releases, and names the step it waits on', async () => {
  const folder = scratch();
  markStarting(folder, new Date(), process.pid, 'a');
  const order: string[] = [];
  const lifecycle = {
    stopping: () => false,
    arm: vi.fn(() => { order.push('arm'); }),
    step: vi.fn(),
  };
  const teardown = vi.fn(async (step: (name: string) => void) => {
    order.push('teardown');
    step('closing the folder runtime');
  });
  await releaseAfterFailure({ localFolder: folder, lifecycle, log, teardown });
  expect(order).toEqual(['arm', 'teardown']);
  expect(teardown).toHaveBeenCalledWith(lifecycle.step);
  expect(readdirSync(folder).filter((name) => name.startsWith('host.starting.'))).toEqual([]);
  rmSync(folder, { recursive: true, force: true });
});

it('leaves a shutdown that is already draining to finish, and keeps the mark until it has', async () => {
  const folder = scratch();
  markStarting(folder, new Date(), process.pid, 'a');
  const teardown = vi.fn(async () => undefined);
  const lifecycle = { stopping: () => true, arm: vi.fn(), step: vi.fn() };
  await releaseAfterFailure({ localFolder: folder, lifecycle, log, teardown });
  expect(teardown).not.toHaveBeenCalled();
  expect(lifecycle.arm).not.toHaveBeenCalled();
  rmSync(folder, { recursive: true, force: true });
});

it('records a failed release in the log and goes on', async () => {
  const folder = scratch();
  const lifecycle = { stopping: () => false, arm: vi.fn(), step: vi.fn() };
  await releaseAfterFailure({
    localFolder: folder, lifecycle, log, teardown: async () => { throw new Error('release failed'); },
  });
  expect(events.some(([name, detail]) => name === 'teardownFailed' && JSON.stringify(detail).includes('release failed')))
    .toBe(true);
  rmSync(folder, { recursive: true, force: true });
});
