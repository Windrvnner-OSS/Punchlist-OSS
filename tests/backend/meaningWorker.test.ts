// @vitest-environment node
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MessagePort, Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { buildWorker } from './meaningWorkerBuildKit';
import {
  bundledMeaningModels, hostMeaning, startMeaningWorker, type MeaningWorkerOptions,
} from '../../src/host/meaningWorkerClient';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { rankingKit, RANKING_DEAL, RANKING_ROOM } from './rankingKit';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { errorText, resultValue } from '../../src/domain/result';
import { emptyDeal, make } from '../app/dealKit';
import { deferred } from '../fixtures/deferred';
import { installErrorNotes, noted } from '../../src/ports/errorNotes';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

let root: string;
let fixture: string;
const searches: MeaningSearch[] = [];
const WORKER_TIMEOUT = 'The meaning search worker did not respond in time.';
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
function start(name: string, retries = 0, inactivityMs?: number) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const spawn = vi.fn((options: MeaningWorkerOptions) =>
    new Worker(fixture, { workerData: { ...options, gate: gate.buffer } }));
  const search = startMeaningWorker({
    localPath: path.join(root, name), modelPath: root, model: 'small', retries, inactivityMs,
  }, spawn);
  searches.push(search);
  return { search, gate, spawn };
}
async function* batches(...texts: string[]) {
  for (const text of texts) yield [text];
}
async function waitForEncode(gate: Int32Array): Promise<void> {
  // The fixture runs on a real thread and notifies gate[0] when its encode starts; the test deadline bounds the wait.
  // Node 22 has `Atomics.waitAsync`; the compiler's library target does not list it yet
  const { waitAsync } = Atomics as unknown as {
    waitAsync(array: Int32Array, index: number, value: number): { async: boolean; value: unknown };
  };
  const waiting = waitAsync.call(Atomics, gate, 0, 0);
  if (waiting.async) await waiting.value;
}
function releaseEncode(gate: Int32Array): void {
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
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
  await waitForEncode(gate);
  expect(yielded).not.toHaveBeenCalled();
  const rank = search.rank('deal', 'credit', ['prior', 'pending']);
  // A main-thread task runs while the worker is blocked inside inference.
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseEncode(gate);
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

test('a silent worker times out overlapping requests and leaves the next call free to restart', async () => {
  const { search, gate, spawn } = start('deadline', 0, 300);
  const docs = ['first', 'second', 'second'];
  const rank = search.rank('deal', 'hold', docs);
  await waitForEncode(gate);
  const needs = search.needs('deal', 'first');
  const [ranked, needed] = await Promise.allSettled([rank, needs]);
  expect(ranked).toEqual({ status: 'fulfilled', value: {
    result: { ok: false, error: { kind: 'failed', message: WORKER_TIMEOUT } },
    status: { serving: null, indexed: 0, total: 2, unembedded: 2 },
  } });
  expect(needed).toMatchObject({ status: 'rejected', reason: { message: WORKER_TIMEOUT } });
  expect(spawn).toHaveBeenCalledTimes(1);
  await expect(search.needs('deal', 'first')).resolves.toBe(true);
  expect(spawn).toHaveBeenCalledTimes(2);
}, 1_500);

test('pull acknowledgments keep a long stream and its queued cover alive', async () => {
  vi.useFakeTimers();
  const { search, gate } = start('progress', 0, 100);
  const reads = Array.from({ length: 3 }, () => ({ pull: deferred<void>(), send: deferred<void>() }));
  async function* input() {
    for (const { pull, send } of reads) {
      pull.resolve(undefined);
      await send.promise;
      yield ['hold'];
    }
  }
  const put = search.put('deal', 'document', input());
  const cover = search.cover('deal', { docIds: ['document'], completeListing: true });
  const finished = Promise.allSettled([put, cover]);
  try {
    for (const { pull, send } of reads) {
      await pull.promise;
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(125);
      Atomics.store(gate, 0, 0);
      Atomics.store(gate, 1, 0);
      send.resolve(undefined);
      await waitForEncode(gate);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(75);
      releaseEncode(gate);
    }
    expect((await finished).map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
    await expect(search.needs('deal', 'document')).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    for (const { send } of reads) send.resolve(undefined);
    releaseEncode(gate);
  }
});

test.each(['pull', 'reply'])('worker progress (%s) renews the deadline of a waiting rank', async (progress) => {
  vi.useFakeTimers();
  const { search, gate } = start(`renew-${progress}`, 0, 100);
  const rank = search.rank('deal', 'await release', ['document']);
  const pulled = deferred<void>();
  async function* input() {
    pulled.resolve(undefined);
    // Wait to reply to the put until the rank proves the pull itself renewed the deadline.
    await rank;
    yield ['document evidence'];
  }
  try {
    await waitForEncode(gate);
    await vi.advanceTimersByTimeAsync(75);
    const put = progress === 'pull' ? Promise.allSettled([search.put('deal', 'document', input())]) : undefined;
    if (put) await pulled.promise;
    else await expect(search.needs('deal', 'document')).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(26);
    releaseEncode(gate);
    expect(await rank).toMatchObject({ result: { ok: true } });
    if (put) expect(await put).toMatchObject([{ status: 'fulfilled' }]);
  } finally {
    releaseEncode(gate);
  }
});

test('a rank still times out while a producer is waiting for its next batch', async () => {
  vi.useFakeTimers();
  const { search, gate, spawn } = start('host-wait', 0, 100);
  const reading = deferred<void>();
  const nextBatch = deferred<void>();
  const send = vi.spyOn(MessagePort.prototype, 'postMessage');
  const close = vi.spyOn(MessagePort.prototype, 'close');
  const toWorker = vi.spyOn(Worker.prototype, 'postMessage');
  async function* input() {
    yield ['partial evidence'];
    reading.resolve(undefined);
    await nextBatch.promise;
    yield ['last batch'];
  }
  const put = search.put('deal', 'document', input());
  const interrupted = Promise.allSettled([put]);
  try {
    await reading.promise;
    // Subscribed before the deadline fires: the worker's one exit event cannot be waited for afterwards.
    const exited = once(spawn.mock.results[0].value, 'exit');
    const posted = send.mock.calls.findIndex(([message]) =>
      Array.isArray(message) && message[0] === 'partial evidence');
    const hostPort = send.mock.contexts[posted];
    expect(hostPort).toBeInstanceOf(MessagePort);
    await vi.advanceTimersByTimeAsync(125);
    const rank = search.rank('deal', 'hold', ['document']);
    await waitForEncode(gate);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(await rank).toMatchObject({ result: { ok: false, error: { kind: 'failed' } } });
    expect(await interrupted).toMatchObject([{ status: 'rejected', reason: { message: WORKER_TIMEOUT } }]);
    // Node also closes its own port to a terminated worker, so only the document channel's two ports are counted.
    await exited;
    const workerPort = toWorker.mock.calls.map(([message]) => message.request.port).find(Boolean);
    expect(close.mock.contexts.filter((port) => port === hostPort)).toHaveLength(1);
    expect(close.mock.contexts.filter((port) => port === workerPort)).toHaveLength(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect(search.needs('deal', 'document')).resolves.toBe(true);
  } finally {
    nextBatch.resolve(undefined);
    send.mockRestore();
    close.mockRestore();
    toWorker.mockRestore();
  }
});

test('an incomplete cover does not wait on the host batch producer', async () => {
  vi.useFakeTimers();
  const search = startMeaningWorker({ localPath: root, modelPath: root, model: 'small', retries: 0, inactivityMs: 100 },
    () => new Worker(`
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', ({ request }) => {
        if (request.kind === 'put') request.port.postMessage('pull');
      });
    `, { eval: true }));
  searches.push(search);
  const reading = deferred<void>();
  const nextBatch = deferred<void>();
  async function* input() {
    reading.resolve(undefined);
    await nextBatch.promise;
    yield ['evidence'];
  }
  const put = search.put('deal', 'document', input());
  try {
    await reading.promise;
    const cover = search.cover('deal', { docIds: ['document'], completeListing: false });
    const finished = Promise.allSettled([put, cover]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect((await finished).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  } finally {
    nextBatch.resolve(undefined);
  }
});

test.each(['replay', 'close', 'timeout'])('a timed-out rank waits for worker exit (%s)', async (outcome) => {
  vi.useFakeTimers();
  const { search, gate, spawn } = start('deadline-exit', 1, 100);
  const rank = search.rank('deal', 'hold', ['document']);
  await waitForEncode(gate);
  const worker: Worker = spawn.mock.results[0].value;
  const terminate = worker.terminate.bind(worker);
  const exiting = deferred<void>();
  const stop = vi.spyOn(worker, 'terminate').mockImplementation(() => exiting.promise.then(terminate));
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(stop).toHaveBeenCalledTimes(1);
    // Let the real replacement backoff pass while the first worker still owns the index.
    await sleep(125);
    expect(spawn).toHaveBeenCalledTimes(1);
    if (outcome === 'close') {
      const closed = search.close();
      exiting.resolve(undefined);
      await closed;
      expect(await rank).toMatchObject({ result: { ok: false, error: { message: 'Meaning search is closed.' } } });
      expect(spawn).toHaveBeenCalledTimes(1);
    } else {
      if (outcome === 'timeout') {
        const failed = {
          result: { ok: false, error: { message: 'The meaning search worker did not restart in time.' } },
        };
        await vi.advanceTimersByTimeAsync(75);
        const later = search.rank('deal', 'credit', ['document']);
        await vi.advanceTimersByTimeAsync(25);
        expect(await Promise.race([rank, sleep(10)])).toMatchObject(failed);
        expect(await Promise.race([later, sleep(10)])).toBeUndefined();
        await vi.advanceTimersByTimeAsync(75);
        expect(await Promise.race([later, sleep(10)])).toMatchObject(failed);
        expect(spawn).toHaveBeenCalledTimes(1);
      }
      releaseEncode(gate);
      exiting.resolve(undefined);
      const recovered = outcome === 'replay' ? rank : search.rank('deal', 'credit', ['document']);
      expect(await recovered).toMatchObject({ result: { ok: true, value: new Map() } });
      expect(spawn).toHaveBeenCalledTimes(2);
    }
  } finally {
    exiting.resolve(undefined);
    stop.mockRestore();
  }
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
  vi.useFakeTimers();
  const { search, gate, spawn } = start('drain', 0, 100);
  const put = search.put('deal', 'document', batches('hold'));
  const queued = search.put('deal', 'queued', batches('pending evidence'));
  const finished = Promise.allSettled([put, queued]);
  await waitForEncode(gate);
  const terminate = vi.spyOn(spawn.mock.results[0].value, 'terminate');
  expect(vi.getTimerCount()).toBe(1);
  const closed = search.close();
  try {
    await vi.advanceTimersByTimeAsync(101);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    releaseEncode(gate);
  }
  expect((await finished).map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
  await closed;
  expect(vi.getTimerCount()).toBe(0);
  expect(terminate).not.toHaveBeenCalled();
  const reopened = start('drain').search;
  expect(await reopened.needs('deal', 'document')).toBe(false);
  expect(await reopened.needs('deal', 'queued')).toBe(false);
});

test('close terminates a stuck encode and leaves no incomplete frame', async () => {
  const { search, gate } = start('close');
  const put = search.put('deal', 'interrupted', batches('partial evidence', 'hold'));
  const result = expect(put).rejects.toThrow('closed');
  await waitForEncode(gate);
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

test('enabled unstaged search uses keywords and records the missing model error', async () => {
  const encoderEntry = path.join(root, 'local-worker.mjs');
  await buildWorker('src/host/meaningWorkerEntry.ts', encoderEntry);
  const spawn = vi.fn((options: MeaningWorkerOptions) => new Worker(encoderEntry, { workerData: options }));
  const localPath = path.join(root, 'unstaged-local');
  const settings = { meaningSearch: true, meaningModel: 'medium' } as const;
  expect(hostMeaning(localPath, { ...settings, meaningSearch: false }, root, spawn)).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
  const search = hostMeaning(localPath, settings, root, spawn)!;
  searches.push(search);
  await checkUnstagedReads(search);
  await checkMissingServingModel(search);
});

test('the host starts the worker with the models folder beside the program', async () => {
  const spawn = vi.fn(() => { throw new Error('stop here'); });
  const settings = { meaningSearch: true, meaningModel: 'small' } as const;
  const search = hostMeaning(path.join(root, 'bundled-local'), settings, root, spawn)!;
  searches.push(search);
  await search.needs('deal', 'doc').catch((error) => noted(error, 'a failure this test lets happen'));
  expect(bundledMeaningModels(root)).toBe(path.join(root, 'meaning-models'));
  expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ modelPath: path.join(root, 'meaning-models') }));
});
async function checkUnstagedReads(search: MeaningSearch): Promise<void> {
  const { ai, add, docs, service } = rankingKit(search);
  const score = vi.spyOn(docs.wordIndex!, 'score');
  // Exercise unstaged keyword search by name, without this PC's optional word index.
  delete docs.wordIndex;
  const name = 'Credit Agreement.pdf';
  const docId = 'doc_000000000000000000000001';
  docs.wanted = async () => [{ docId, name, read: () => new TextEncoder().encode(name) }];
  const note = vi.fn();
  installErrorNotes(note);
  const made = make({ ai });
  try {
    const deal = await emptyDeal(made);
    add({ docId, name, folder: RANKING_ROOM, rel: name, hash: docId, size: 1, pages: 1 }, null, deal);
    expect(await createCatalogSession(made.store).dispatch({ name: 'RankDocuments', input: { deal, query: 'credit' } }))
      .toMatchObject({ ok: true, value: { data: { items: [{ docId, name, rank: 1 }], meaningIndex: null } } });
    const reply = vi.fn()
      .mockReturnValueOnce(JSON.stringify({ tool: 'search', what: 'documents', query: 'credit' }))
      .mockReturnValue(JSON.stringify({ text: 'Credit agreement found.', sources: [] }));
    service.script = reply;
    const response = resultValue(await ai.answer({
      dealId: deal, message: 'Find the credit agreement.', history: [], model: 'standard',
    }));
    expect(response.research?.steps[0].result).toContain('1 opened');
    expect(reply.mock.calls[1][0].prompt).toContain(name);
    const notes = note.mock.calls.flat().filter(({ text }) => text.includes('meaning search model files are missing.'));
    expect(notes).toHaveLength(2);
    for (const { text } of notes) expect(text).toContain(path.join(root, 'meaning-models', 'medium'));
    expect(score).not.toHaveBeenCalled();
  } finally {
    made.store.dispose();
    installErrorNotes(undefined);
  }
}
async function checkMissingServingModel(search: MeaningSearch): Promise<void> {
  const { search: previous } = start('unstaged-local');
  await previous.put(RANKING_DEAL, 'previous', batches('signed agreement'));
  await previous.cover(RANKING_DEAL, { docIds: ['previous'], completeListing: true });
  await previous.close();
  const message = expect.stringContaining('The small meaning search model files are missing.');
  expect(await search.rank(RANKING_DEAL, 'credit', ['previous'])).toMatchObject({
    result: { ok: false, error: { message } },
    status: { serving: 'small', indexed: 0, total: 1, unembedded: 0 },
  });
}

test('loads the worker next to the built program even when the installation path has spaces', async () => {
  const workerFolder = path.join(root, 'installed program', 'dist-cli');
  await mkdir(workerFolder, { recursive: true });
  await copyFile(fixture, path.join(workerFolder, 'meaning-worker.mjs'));
  const search = hostMeaning(root, { meaningSearch: true, meaningModel: 'small' }, workerFolder)!;
  searches.push(search);
  await expect(search.needs('deal', 'document')).resolves.toBe(true);
});

test('keeps the worker error event cause on an in-flight request', async () => {
  const { search, gate, spawn } = start('error-event');
  const pending = search.rank('deal', 'hold', ['document']);
  await waitForEncode(gate);
  const worker: Worker = spawn.mock.results[0].value;
  const crash = new Error('worker thread crashed', { cause: new Error('encoder access denied') });
  worker.emit('error', crash);
  releaseEncode(gate);
  const result = await pending;
  expect(result.result.ok ? '' : errorText(result.result.error)).toContain('encoder access denied');
});
