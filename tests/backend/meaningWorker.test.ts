// @vitest-environment node
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { rolldown } from 'rolldown';
import { desktopMeaning, startMeaningWorker, type MeaningWorkerOptions } from '../../src/desktop/meaningWorkerClient';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { rankingKit, RANKING_DEAL, RANKING_ROOM } from './rankingKit';
import { buildEnglishRoom } from './searchRelevance/englishRoom';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { serve } from '../../src/desktop/host';
import { resultValue } from '../../src/domain/result';
import { bridged } from '../../src/shell/bridge';
import type { AiService } from '../../src/ports';
import { emptyDeal, make } from '../app/dealKit';
import { deferred } from '../fixtures/deferred';

let root: string;
let fixture: string;
const searches: MeaningSearch[] = [];
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'meaning-worker-'));
  fixture = path.join(root, 'worker.mjs');
  await buildWorker('tests/backend/meaningWorkerFixture.ts', fixture);
});
afterEach(async () => {
  await Promise.all(searches.splice(0).map((search) => search.close()));
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function buildWorker(input: string, file: string): Promise<void> {
  const bundle = await rolldown({ input, external: [/^node:/, '@huggingface/transformers'] });
  try {
    await bundle.write({ file, format: 'esm' });
  } finally {
    await bundle.close();
  }
}

function start(name: string, retries = 0) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const spawn = vi.fn((options: MeaningWorkerOptions) =>
    new Worker(fixture, { workerData: { ...options, gate: gate.buffer } }));
  const search = startMeaningWorker({
    localPath: path.join(root, name), modelPath: root, model: 'small', retries,
  }, spawn);
  searches.push(search);
  return { search, gate, spawn };
}

async function* batches(...texts: string[]) {
  for (const text of texts) yield [text];
}

test('acknowledges encoded batches and serves a waiting rank between batches', async () => {
  const { search, gate } = start('boundary');
  await search.put('deal', 'prior', batches('credit agreement'));
  const yielded = vi.fn();
  const finalBatch = deferred<void>();
  async function* input() {
    yield ['hold'];
    yielded();
    await finalBatch.promise;
    yield ['final page'];
  }
  const pending = search.put('deal', 'pending', input());
  await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1));
  expect(yielded).not.toHaveBeenCalled();
  const rank = search.rank('deal', 'credit', ['prior', 'pending']);
  // A main-thread task runs while the worker is blocked inside inference.
  await new Promise<void>((resolve) => setImmediate(resolve));
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
  try {
    expect(await rank).toMatchObject({ result: { ok: true, value: new Map([['prior', 1]]) } });
  } finally {
    finalBatch.resolve(undefined);
  }
  await pending;
  expect(await search.needs('deal', 'pending')).toBe(false);
});

test('settles waiting requests after worker exit and restarts on the next request', async () => {
  const { search, spawn } = start('exit', 1);
  const put = search.put('deal', 'interrupted', batches('partial evidence', 'exit'));
  const waiting = search.put('deal', 'queued', batches('queued evidence'));
  const settled = await Promise.allSettled([put, waiting]);
  expect(settled.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  const next = search.needs('deal', 'interrupted');
  const queued = search.needs('deal', 'queued');
  const spawningImmediately = spawn.mock.calls.length;
  expect(await Promise.all([next, queued])).toEqual([true, true]);
  expect(spawningImmediately).toBe(1);
  expect(spawn).toHaveBeenCalledTimes(2);
  await search.put('deal', 'recovered', batches('signed agreement'));
  await expect(search.put('deal', 'second interruption', batches('exit'))).rejects.toThrow('worker stopped');
  await expect(search.needs('deal', 'second interruption')).resolves.toBe(true);
  expect(spawn).toHaveBeenCalledTimes(3);
});

test('a rank that exhausts its restart budget leaves later calls free to share a replacement', async () => {
  const { search, spawn } = start('rank-recovery', 1);
  const docs = ['first', 'second', 'second'];
  const status = { serving: null, indexed: 0, total: 2, unembedded: 2 };
  expect(await search.rank('deal', 'exit', docs)).toEqual({
    result: { ok: false, error: { kind: 'failed', message: 'The meaning search worker stopped.' } }, status,
  });
  expect(spawn).toHaveBeenCalledTimes(2);

  const rank = search.rank('deal', 'credit', docs);
  const needs = search.needs('deal', 'first');
  expect(spawn).toHaveBeenCalledTimes(2);
  await expect(Promise.all([rank, needs])).resolves.toEqual([{ result: { ok: true, value: new Map() }, status }, true]);
  expect(spawn).toHaveBeenCalledTimes(3);
});

test('a protocol error with the worker-stop message is not replayed', async () => {
  const stoppedMessage = 'The meaning search worker stopped.';
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.on('message', ({ id, request }) => {
      if (request.docId === 'failed') {
        parentPort.postMessage({ id, error: workerData });
        return;
      }
      parentPort.postMessage({ id, value: true });
      if (request.kind === 'close') parentPort.close();
    });
  `, { eval: true, workerData: stoppedMessage });
  const send = vi.spyOn(worker, 'postMessage');
  const spawn = vi.fn(() => worker);
  const search = startMeaningWorker({ localPath: root, modelPath: root, model: 'small', retries: 1 }, spawn);
  searches.push(search);

  await expect(search.needs('deal', 'failed')).rejects.toThrow(stoppedMessage);
  expect(send).toHaveBeenCalledTimes(1);
  await expect(search.needs('deal', 'healthy')).resolves.toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test('interrupted puts never replay their streams and leave each document pending', async () => {
  const { search, spawn } = start('put-recovery', 1);
  await expect(search.put('deal', 'first', batches('partial evidence', 'exit'))).rejects.toThrow('worker stopped');
  expect(spawn).toHaveBeenCalledTimes(1);
  await expect(search.put('deal', 'second', batches('partial evidence', 'exit'))).rejects.toThrow('worker stopped');
  expect(spawn).toHaveBeenCalledTimes(2);
  await expect(Promise.all([search.needs('deal', 'first'), search.needs('deal', 'second')])).resolves.toEqual([
    true, true,
  ]);
  expect(spawn).toHaveBeenCalledTimes(3);
});

test('closing during replacement backoff prevents another worker from opening', async () => {
  const { search, spawn } = start('close-during-replacement', 1);
  await expect(search.put('deal', 'interrupted', batches('exit'))).rejects.toThrow('worker stopped');
  const needs = expect(search.needs('deal', 'interrupted')).rejects.toThrow('closed');
  await search.close();
  await needs;
  expect(spawn).toHaveBeenCalledTimes(1);
});

test('close drains a pending encode before disposing the worker', async () => {
  const { search, gate, spawn } = start('drain');
  const put = search.put('deal', 'document', batches('hold'));
  const queued = search.put('deal', 'queued', batches('pending evidence'));
  await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1));
  const terminate = vi.spyOn(spawn.mock.results[0].value, 'terminate');
  const closed = search.close();
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
  await expect(Promise.all([put, queued])).resolves.toEqual([undefined, undefined]);
  await closed;
  expect(terminate).not.toHaveBeenCalled();
  const reopened = start('drain').search;
  expect(await reopened.needs('deal', 'document')).toBe(false);
  expect(await reopened.needs('deal', 'queued')).toBe(false);
});

test('close terminates a stuck encode and leaves no incomplete frame', async () => {
  const { search, gate } = start('close');
  const put = search.put('deal', 'interrupted', batches('partial evidence', 'hold'));
  const result = expect(put).rejects.toThrow('closed');
  await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1));
  await search.close();
  await result;
  expect(await start('close').search.needs('deal', 'interrupted')).toBe(true);
});

test('separate backend roots keep their frames separate and unused clients spawn nothing', async () => {
  const { search, spawn } = start('unused');
  await search.close();
  expect(spawn).not.toHaveBeenCalled();
  const first = start('first').search;
  const second = start('second').search;
  await first.put('deal', 'doc', batches('signed purchase agreement'));
  expect(await first.needs('deal', 'doc')).toBe(false);
  expect(await second.needs('deal', 'doc')).toBe(true);
});

test('enabled unstaged search returns model errors and coverage through the document rank', async () => {
  const encoderEntry = path.join(root, 'local-worker.mjs');
  await buildWorker('src/desktop/meaningWorkerEntry.ts', encoderEntry);
  const spawn = vi.fn((options: MeaningWorkerOptions) => new Worker(encoderEntry, { workerData: options }));
  const localPath = path.join(root, 'unstaged-local');
  const settings = { meaningSearch: true, meaningModel: 'medium' } as const;
  expect(desktopMeaning(localPath, root, undefined, { ...settings, meaningSearch: false }, spawn)).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
  const search = desktopMeaning(localPath, root, undefined, settings, spawn)!;
  searches.push(search);
  await checkUnstagedReads(search);
  await checkMissingServingModel(search);
});

async function checkUnstagedReads(search: MeaningSearch): Promise<void> {
  const { ai, add, docs, service } = rankingKit(search);
  const score = vi.spyOn(docs.wordIndex!, 'score');
  const bridge = bridgeAi(ai);
  const made = make({ ai: { ...bridge } });
  try {
    const deal = await emptyDeal(made);
    for (const { id, name, pages } of buildEnglishRoom(1).docs) {
      add({ docId: id, name, folder: RANKING_ROOM, rel: name, hash: id, size: 1, pages: pages.length }, null, deal);
    }
    const catalog = createCatalogSession(made.store, { kind: 'outside' });
    const message = 'The medium meaning search model files are missing.';
    expect(await catalog.dispatch({ name: 'RankDocuments', input: { deal, query: 'credit' } })).toMatchObject({
      ok: false,
      error: { message, meaningIndex: { serving: null, indexed: 0, total: 1000, unembedded: 1000 } },
    });
    const reply = vi.fn()
      .mockReturnValueOnce(JSON.stringify({ tool: 'search', what: 'documents', query: 'credit' }))
      .mockReturnValue(JSON.stringify({ text: 'Search unavailable.', sources: [] }));
    service.script = reply;
    const response = resultValue(await bridge.answer({
      dealId: deal, message: 'Find the credit agreement.', history: [], model: 'standard',
    }));
    expect(response.research?.steps[0].result).toContain(message);
    expect(reply.mock.calls[1][0].prompt).toContain(message);
    expect(score).not.toHaveBeenCalled();
  } finally {
    made.store.dispose();
  }
}

function bridgeAi(ai: AiService): AiService {
  const bridge = serve({ ai });
  return bridged({
    ...bridge,
    describe: async () => bridge.describe(),
    call: async (service, method, args) => structuredClone(await bridge.call(service, method, structuredClone(args))),
    on: () => () => {},
    pathFor: () => '',
  }, bridge.describe()).ai;
}

async function checkMissingServingModel(search: MeaningSearch): Promise<void> {
  const { search: previous } = start('unstaged-local');
  await previous.put(RANKING_DEAL, 'previous', batches('signed agreement'));
  await previous.cover(RANKING_DEAL, { docIds: ['previous'], completeListing: true });
  await previous.close();
  expect(await search.rank(RANKING_DEAL, 'credit', ['previous'])).toMatchObject({
    result: { ok: false, error: { message: 'The small meaning search model files are missing.' } },
    status: { serving: 'small', indexed: 0, total: 1, unembedded: 0 },
  });
}

test('starts the installed worker from its unpacked physical path', async () => {
  const resources = path.join(root, 'packaged resources');
  const workerFolder = path.join(resources, 'app.asar.unpacked', 'dist-desktop');
  await mkdir(workerFolder, { recursive: true });
  await copyFile(fixture, path.join(workerFolder, 'meaning-worker.mjs'));
  const search = desktopMeaning(root, root, resources, { meaningSearch: true, meaningModel: 'small' })!;
  searches.push(search);
  await expect(search.needs('deal', 'document')).resolves.toBe(true);
});
