import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// A start that fails after the host owns its endpoint releases it inside the host's stop bound (the lifecycle owner).
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { markStarting } from '../../src/host/hostLog';
import { markedStart, releaseAfterFailure } from '../../src/host/hostFailureRelease';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const scratch = () => mkdtempSync(path.join(tmpdir(), 'punchlist-release-'));
const marks = (folder: string) => readdirSync(folder).filter((name) => name.startsWith('host.starting.'));
const eventsOf = () => {
  const events: Array<[string, unknown]> = [];
  const event = (name: string, detail?: Record<string, unknown>) => { events.push([name, detail]); };
  return { events, log: { event } };
};

it('records the start error first, then releases through the lifecycle, then clears the mark', async () => {
  const folder = scratch();
  markStarting(folder, new Date(), process.pid, 'a');
  const { events, log } = eventsOf();
  const lifecycle = { stopping: () => false, release: vi.fn(async () => { events.push(['release', marks(folder)]); }) };
  await releaseAfterFailure({ localFolder: folder, lifecycle, log, error: new Error('setup failed') });
  expect(events.map(([name]) => name)).toEqual(['startFailed', 'release']);
  expect(JSON.stringify(events[0])).toContain('setup failed');
  expect(events[1]?.[1]).toHaveLength(1); // the mark was still there while the release ran
  expect(marks(folder)).toEqual([]);
  rmSync(folder, { recursive: true, force: true });
});

it('leaves a shutdown that is already draining to finish and keeps the mark', async () => {
  const folder = scratch();
  markStarting(folder, new Date(), process.pid, 'a');
  const { log } = eventsOf();
  const lifecycle = { stopping: () => true, release: vi.fn(async () => undefined) };
  await releaseAfterFailure({ localFolder: folder, lifecycle, log, error: new Error('setup failed') });
  expect(lifecycle.release).not.toHaveBeenCalled();
  expect(marks(folder)).toHaveLength(1);
  rmSync(folder, { recursive: true, force: true });
});

it('a failed backend start logs its error, starts the stop deadline, clears the mark and rethrows', async () => {
  const folder = scratch();
  const { events, log } = eventsOf();
  const lifecycle = { arm: vi.fn() };
  const failure = new Error('backend start failed');
  await expect(markedStart({
    localFolder: folder, log, lifecycle, start: async () => { throw failure; },
  })).rejects.toBe(failure);
  expect(JSON.stringify(events)).toContain('backend start failed');
  expect(lifecycle.arm).toHaveBeenCalledTimes(1);
  expect(marks(folder)).toEqual([]);
  rmSync(folder, { recursive: true, force: true });
});

it('a backend start that succeeds leaves its mark for the host to clear when it is ready', async () => {
  const folder = scratch();
  const { log } = eventsOf();
  const lifecycle = { arm: vi.fn() };
  await markedStart({ localFolder: folder, log, lifecycle, start: async () => 'started' });
  expect(lifecycle.arm).not.toHaveBeenCalled();
  expect(marks(folder)).toHaveLength(1);
  rmSync(folder, { recursive: true, force: true });
});
