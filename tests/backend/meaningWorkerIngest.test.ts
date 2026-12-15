// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { ingestMeaning, windowsFromUnits } from '../../src/backend/meaningIngest';
import { meaningRecords } from '../../src/backend/meaningRecords';
import { startMeaningWorker } from '../../src/host/meaningWorkerClient';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { buildWorker } from './meaningWorkerBuildKit';

vi.setConfig(processDeadlines('testTimeout'));

test.each(['document', 'question'] as const)('%s ingest keeps the missing-model diagnostic from the worker',
  async (kind) => {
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
      if (kind === 'document') {
        const ingested = ingestMeaning(search, 'deal', 'doc', windowsFromUnits(['Credit agreement']), 1);
        await expect(ingested).resolves.toBe(false);
      } else {
        const cover = vi.spyOn(search, 'cover');
        const questions = [{ id: 'question', text: 'Credit agreement' }];
        await expect(meaningRecords(search)('deal', 'asked', 'credit', questions)).resolves.toBeNull();
        expect(cover).not.toHaveBeenCalled();
      }
      expect(notes).toContainEqual(expect.objectContaining({
        what: kind === 'document' ? 'indexing a document for search (deal/doc)' : 'Record search used keyword ranking',
        text: expect.stringContaining(path.join(modelPath, 'small')),
      }));
    } finally {
      installErrorNotes(undefined);
      await search.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test('a crashed worker rejects its pending document call with the stop message and original cause', async () => {
  const search = startMeaningWorker({
    localPath: '.', modelPath: '.', model: 'small', retries: 0,
  }, () => new Worker(
    "require('node:worker_threads').parentPort.once('message', () => { throw new Error('worker crashed'); });",
    { eval: true },
  ));
  try {
    await expect(search.needs('deal-crash', 'doc-crash', 1)).rejects.toMatchObject({
      message: 'The meaning search worker stopped.',
      cause: expect.objectContaining({ message: 'worker crashed' }),
    });
  } finally {
    await search.close();
  }
});
