import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { startMeaningWorker, type MeaningWorkerOptions } from '../../src/host/meaningWorkerClient';
import { processTimeout } from '../deadlines';
import { buildWorker } from './meaningWorkerBuildKit';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

export let root: string;
export let fixture: string;
export const searches: MeaningSearch[] = [];
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'meaning-worker-'));
  fixture = path.join(root, 'worker.mjs');
  await buildWorker('tests/backend/meaningWorkerFixture.ts', fixture);
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(searches.splice(0).map((search) => search.close()));
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});
export function start(name: string, retries = 0, inactivityMs?: number) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const spawn = vi.fn((options: MeaningWorkerOptions) =>
    new Worker(fixture, { workerData: { ...options, gate: gate.buffer } }));
  const search = startMeaningWorker({
    localPath: path.join(root, name), modelPath: root, model: 'small', retries, inactivityMs,
  }, spawn);
  searches.push(search);
  return { search, gate, spawn };
}
export async function waitForEncode(gate: Int32Array): Promise<void> {
  // The fixture runs on a real thread and notifies gate[0] when its encode starts; the test deadline bounds the wait.
  // Node 22 has `Atomics.waitAsync`; the compiler's library target does not list it yet
  const { waitAsync } = Atomics as unknown as {
    waitAsync(array: Int32Array, index: number, value: number): { async: boolean; value: unknown };
  };
  const waiting = waitAsync.call(Atomics, gate, 0, 0);
  if (waiting.async) await waiting.value;
}
export function releaseEncode(gate: Int32Array): void {
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
}
