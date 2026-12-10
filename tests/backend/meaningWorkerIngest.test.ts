// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test } from 'vitest';
import { ingestMeaning, windowsFromUnits } from '../../src/backend/meaningIngest';
import { startMeaningWorker } from '../../src/host/meaningWorkerClient';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { processTimeout } from '../deadlines';
import { buildWorker } from './meaningWorkerBuildKit';

test('ingest continues without vectors and notes the missing file path from the worker', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'meaning-worker-ingest-'));
  const modelPath = path.join(root, 'models');
  const entry = path.join(root, 'worker.mjs');
  const search = startMeaningWorker({
    localPath: root, modelPath, model: 'small', retries: 0,
  }, (options) => new Worker(entry, { workerData: options }));
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    await buildWorker('src/host/meaningWorkerEntry.ts', entry);
    await expect(ingestMeaning(search, 'deal', 'doc', windowsFromUnits(['Credit agreement']))).resolves.toBe(false);
    expect(notes).toEqual([expect.objectContaining({
      text: expect.stringContaining(path.join(modelPath, 'small')),
    })]);
  } finally {
    installErrorNotes(undefined);
    await search.close();
    await rm(root, { recursive: true, force: true });
  }
}, processTimeout);
