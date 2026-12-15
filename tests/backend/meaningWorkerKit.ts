// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';
import { buildWorker } from './meaningWorkerBuildKit';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { MeaningShare } from '../../src/backend/meaningShare';
import { startMeaningWorker, type MeaningWorkerOptions } from '../../src/host/meaningWorkerClient';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { waitForAtomics } from '../fixtures/atomics';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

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

export function start(name: string, retries = 0, inactivityMs?: number, vectorShare?: string) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const spawn = vi.fn((options: MeaningWorkerOptions) =>
    new Worker(fixture, { workerData: { ...options, gate: gate.buffer, vectorShare } }));
  const search = startMeaningWorker({
    localPath: path.join(root, name), modelPath: root, model: 'small', retries, inactivityMs,
  }, spawn);
  searches.push(search);
  return { search, gate, spawn };
}

export async function* batches(...texts: string[]) {
  for (const text of texts) yield [text];
}

export async function waitForEncode(gate: Int32Array): Promise<void> {
  // The real worker signals its first encode before it waits for release.
  const result = await waitForAtomics(gate, 0, 0, processTimeout);
  expect(result, 'The meaning worker did not reach encode').not.toBe('timed-out');
  expect(Atomics.load(gate, 0)).toBe(1);
}

export function releaseEncode(gate: Int32Array): void {
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
}

export function startShared(name: string, inactivityMs: number) {
  const vectorShare = path.join(root, `${name}-shared`);
  const shared = () => new MeaningShare(vectorShare, 'small', '0123456789abcdef', 384);
  const sharedOptions = {
    localPath: path.join(root, `${name}-publisher`),
    model: 'small' as const,
    shared,
    encoder: {
      async encode(_model: unknown, _kind: unknown, texts: readonly string[]) {
        const vectors = new Float32Array(384 * texts.length);
        for (let offset = 0; offset < vectors.length; offset += 384) vectors[offset] = 1;
        return vectors;
      },
      async dispose() {},
    },
  };
  const sharedSearch = openMeaningIndex(sharedOptions);
  searches.push(sharedSearch);
  return { ...start(name, 0, inactivityMs, vectorShare), sharedSearch };
}
