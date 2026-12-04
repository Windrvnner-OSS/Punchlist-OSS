// @vitest-environment node
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { rolldown } from 'rolldown';
import { desktopMeaning, startMeaningWorker, type MeaningWorkerOptions } from '../../src/desktop/meaningWorkerClient';
import { ingestWhileReading } from '../../src/backend/meaningIngest';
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

function start(name: string) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const spawn = vi.fn((options: MeaningWorkerOptions) =>
    new Worker(fixture, { workerData: { ...options, gate: gate.buffer } }));
  const search = startMeaningWorker({
    localPath: path.join(root, name), modelPath: root, model: 'small', retries: 0,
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
  const { search, spawn } = start('exit');
  const put = search.put('deal', 'interrupted', batches('partial evidence', 'exit'));
  const waiting = search.put('deal', 'queued', batches('queued evidence'));
  const settled = await Promise.allSettled([put, waiting]);
  expect(settled.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  expect(await search.needs('deal', 'interrupted')).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(2);
});

test('a worker exit during a shared extraction preserves the pending read failure', async () => {
  const { search, spawn } = start('extract');
  const held = deferred<void>();
  const reading = deferred<void>();
  async function* source() {
    for (let row = 0; row < 31; row++) yield `Credit agreement clause ${row}`;
    reading.resolve(undefined);
    await held.promise;
    yield 'Merger consent';
  }

  const ingestion = ingestWhileReading(search, 'deal', 'workbook', source());
  const outcome = ingestion.then(() => 'read succeeded', (error: Error) => error.message);
  await reading.promise;
  await spawn.mock.results[0].value.terminate();
  await new Promise<void>((resolve) => setImmediate(resolve));
  held.reject(new Error('The final sheet could not be read.'));
  expect(await outcome).toBe('The final sheet could not be read.');
  expect(await search.needs('deal', 'workbook')).toBe(true);
});

test('close cancels a held encode and leaves no incomplete frame', async () => {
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
