import type { KnownMeaningScores } from '../backend/meaningSearch';
import { on } from 'node:events';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { control, type Control } from '../control';
import type { MeaningModel } from '../domain/meaningSearch';
import type { MeaningCandidatePair, MeaningCoverage, MeaningRanking, MeaningSearch } from '../backend/meaningSearch';
import { errorText, fail } from '../domain/result';
import { type ErrorNote, recordNote } from '../ports/errorNotes';
import { LATE, settledWithin } from './boundedWait';

export interface MeaningWorkerOptions {
  localPath: string;
  sharedPath?: string;
  modelPath: string;
  model: MeaningModel;
  retries: number;
  workerPath?: string;
  inactivityMs?: number;
}

export type MeaningRequest =
  | { kind: 'needs'; dealId: string; docId: string; pass: number }
  | { kind: 'missing' | 'adopt'; dealId: string; docIds: readonly string[]; pass: number }
  | { kind: 'put'; dealId: string; docId: string; port: MessagePort }
  | { kind: 'cover'; dealId: string; coverage: MeaningCoverage; pass: number }
  | { kind: 'rank'; dealId: string; query: string; docIds: readonly string[] }
  | { kind: 'scoreCandidatePairs'; dealId: string; pairs: readonly MeaningCandidatePair[]; known?: KnownMeaningScores }
  | { kind: 'endPass'; pass: number }
  | { kind: 'endIngestion' | 'close' };

export type MeaningReply =
  | ({ id: number } & ({ value: unknown } | { error: string; code?: 'missingModel' }))
  | { note: ErrorNote };

type PutRequest = Extract<MeaningRequest, { kind: 'put' }>;
type WorkerCall = Exclude<MeaningRequest, PutRequest> | (Omit<PutRequest, 'port'> & {
  batches: AsyncIterable<readonly string[]>;
});

interface WaitingCall {
  waitsForIngestion: boolean;
  batchRead?: { active: boolean };
  resolve(value: unknown): void;
  reject(error: Error): void;
}

const RESPAWN_DELAY_MS = 100;
const CLOSE_TIMEOUT_MS = 1_000;
const searchClosed = () => new Error('Meaning search is closed.');

function waitsForIngestion(request: MeaningRequest): boolean {
  switch (request.kind) {
    case 'put':
    case 'endIngestion':
    case 'needs':
    case 'missing':
    case 'adopt':
      return true;
  }
  // LocalMeaningIndex queues coverage only for a complete, non-empty inventory (#1823).
  return request.kind === 'cover' && request.coverage.completeListing && request.coverage.docIds.length > 0;
}

class WorkerStopped extends Error {
  constructor(message = 'The meaning search worker stopped.') {
    super(message);
  }
}

class WorkerConnection {
  private readonly pending = new Map<number, WaitingCall>();
  readonly exited: Promise<void>;
  private nextId = 0;
  private stopped?: Error;
  private drained?: () => void;
  private deadline?: ReturnType<typeof setTimeout>;
  private closing = false;
  private termination?: Promise<number>;

  constructor(private readonly worker: Worker, private readonly inactivityMs: number) {
    worker.on('message', (reply: MeaningReply) => {
      if ('note' in reply) {
        recordNote(reply.note);
        return;
      }
      const call = this.pending.get(reply.id);
      if (!call) return;
      if ('error' in reply) call.reject(Object.assign(new Error(reply.error), { code: reply.code }));
      else call.resolve(reply.value);
      this.finish(reply.id, true);
    });
    worker.on('error', (error) => this.stop(Object.assign(new WorkerStopped(), { cause: error })));
    this.exited = new Promise<void>((resolve) => {
      worker.once('exit', () => {
        this.stop(new WorkerStopped());
        resolve();
      });
    });
  }

  get alive(): boolean {
    return !this.stopped;
  }

  private stop(error: Error): void {
    this.stopped ??= error;
    this.clearDeadline();
    for (const call of this.pending.values()) call.reject(this.stopped);
    this.pending.clear();
    this.drained?.();
  }

  private terminate(error: Error): Promise<number> {
    this.stop(error);
    return this.termination ??= this.worker.terminate();
  }

  private finish(id: number, progress: boolean): void {
    this.pending.delete(id);
    this.watchDeadline(progress);
    if (!this.pending.size) this.drained?.();
  }

  private clearDeadline(): void {
    clearTimeout(this.deadline);
    this.deadline = undefined;
  }

  private hasRunnableCall(): boolean {
    if (this.closing || !this.pending.size) return false;
    let waitingForBatch = false;
    for (const call of this.pending.values()) {
      if (!call.waitsForIngestion) return true;
      if (call.batchRead?.active) waitingForBatch = true;
    }
    return !waitingForBatch;
  }

  private watchDeadline(progress = false): void {
    const runnable = this.hasRunnableCall();
    if (progress || !runnable) this.clearDeadline();
    if (!runnable || this.deadline) return;
    this.deadline = setTimeout(() => {
      void this.terminate(new WorkerStopped('The meaning search worker did not respond in time.'));
    }, this.inactivityMs);
  }

  request<T>(call: WorkerCall): Promise<T> {
    if (call.kind !== 'put') return this.post<T>(call);
    const { batches, ...message } = call;
    const batchRead = { active: false };
    return sendDocument(batches, (port) => this.post<T>({ ...message, port }, batchRead), (reading) => {
      batchRead.active = reading;
      this.watchDeadline(reading);
    });
  }

  private post<T>(request: MeaningRequest, batchRead?: WaitingCall['batchRead']): Promise<T> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        waitsForIngestion: waitsForIngestion(request), batchRead, resolve: (value) => resolve(value as T), reject,
      });
      try {
        this.worker.postMessage({ id, request }, request.kind === 'put' ? [request.port] : []);
        this.watchDeadline();
      } catch (error) {
        this.finish(id, false);
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.clearDeadline();
    let closed = false;
    try {
      closed = (await settledWithin(this.closeGracefully(), CLOSE_TIMEOUT_MS)) !== LATE;
    } finally {
      if (!closed) await this.terminate(searchClosed());
    }
  }

  private async closeGracefully(): Promise<true> {
    if (this.pending.size) {
      await new Promise<void>((resolve) => {
        this.drained = resolve;
      });
    }
    if (this.alive) await this.request({ kind: 'close' });
    await this.exited;
    return true;
  }
}

const spawnWorker = (options: MeaningWorkerOptions) =>
  new Worker(options.workerPath ?? new URL('./meaning-worker.mjs', import.meta.url), { workerData: options });

function shareReplacement(ready: Promise<WorkerConnection>, waitMs: number): () => Promise<WorkerConnection> {
  const waiting = new Set<() => void>();
  const settle = () => {
    for (const finish of waiting) finish();
    waiting.clear();
  };
  void ready.then(settle, settle);
  return () => new Promise<WorkerConnection>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      resolve(ready);
    };
    const timer = setTimeout(() => {
      // Stop waiting without canceling the replacement or retaining this caller until the worker exits (#1888).
      waiting.delete(finish);
      reject(new WorkerStopped('The meaning search worker did not restart in time.'));
    }, waitMs);
    waiting.add(finish);
  });
}

export function startMeaningWorker(options: MeaningWorkerOptions, spawn = spawnWorker): MeaningSearch {
  const inactivityMs = options.inactivityMs ?? control.timings.modelCall;
  let connection: WorkerConnection | undefined;
  let closing: Promise<void> | undefined;
  let replacement: (() => Promise<WorkerConnection>) | undefined;

  const connect = () => {
    connection = new WorkerConnection(spawn(options), inactivityMs);
    return connection;
  };

  const respawn = async (previous: WorkerConnection) => {
    try {
      // An error can precede exit. Wait before the replacement opens the same index (#1888).
      await previous.exited;
      await sleep(RESPAWN_DELAY_MS);
      if (closing) throw searchClosed();
      return connect();
    } finally {
      replacement = undefined;
    }
  };
  const waitForReplacement = (previous: WorkerConnection) =>
    (replacement ??= shareReplacement(respawn(previous), inactivityMs))();

  const request = async <T>(call: WorkerCall): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      if (closing) throw searchClosed();
      const current = connection ?? connect();
      const ready = current.alive ? current : await waitForReplacement(current);
      if (closing) throw searchClosed();
      try {
        return await ready.request<T>(call);
      } catch (error) {
        // A put transfers its stream once. The next indexing pass supplies a new stream (#1888).
        if (!(error instanceof WorkerStopped) || call.kind === 'put' || attempt >= options.retries) throw error;
      }
    }
  };

  return {
    needs: (dealId, docId, pass) => request({ kind: 'needs', dealId, docId, pass }),
    missing: (dealId, docIds, pass) => request({ kind: 'missing', dealId, docIds, pass }),
    adopt: (dealId, docIds, pass) => request({ kind: 'adopt', dealId, docIds, pass }),
    put: (dealId, docId, batches) => request({ kind: 'put', dealId, docId, batches }),
    cover: (dealId, coverage, pass) => request({ kind: 'cover', dealId, coverage, pass }),
    scoreCandidatePairs: (dealId, pairs, known) => request({ kind: 'scoreCandidatePairs', dealId, pairs, known }),
    async rank(dealId, query, docIds): Promise<MeaningRanking> {
      try {
        return await request<MeaningRanking>({ kind: 'rank', dealId, query, docIds });
      } catch (error) {
        return { result: fail({ kind: 'failed', message: errorText(error) }) };
      }
    },
    endPass: (pass) => connection?.alive ? request({ kind: 'endPass', pass }) : Promise.resolve(),
    endIngestion: () => connection?.alive ? request({ kind: 'endIngestion' }) : Promise.resolve(),
    close: () => closing ??= connection?.close() ?? Promise.resolve(),
  };
}

async function sendDocument<T>(
  batches: AsyncIterable<readonly string[]>, send: (port: MessagePort) => Promise<T>,
  reportReading: (reading: boolean) => void,
): Promise<T> {
  const { port1, port2 } = new MessageChannel();
  try {
    const [, reply] = await Promise.all([supplyBatches(port1, batches, reportReading), send(port2)]);
    return reply;
  } finally {
    port1.close();
    port2.close();
    // The worker can process the port closure even if the producer failed instead of supplying a batch.
    reportReading(false);
  }
}

async function supplyBatches(
  port: MessagePort, batches: AsyncIterable<readonly string[]>, reportReading: (reading: boolean) => void,
): Promise<void> {
  const source = batches[Symbol.asyncIterator]();
  let finished = false;
  try {
    for await (const _pull of on(port, 'message', { close: ['close'] })) {
      reportReading(true);
      const next = await source.next();
      finished = !!next.done;
      port.postMessage(finished ? null : next.value);
      reportReading(false);
      if (finished) return;
    }
  } finally {
    if (!finished) await source.return?.();
  }
}

/** The meaning models ship in one folder beside the built program, as the bundled LibreOffice does (#1739). */
export const bundledMeaningModels = (program: string) => path.join(program, 'meaning-models');

export function hostMeaning(
  localPath: string, search: Pick<Control['search'], 'meaningSearch' | 'meaningModel'> = control.search,
  program = path.dirname(fileURLToPath(import.meta.url)), spawn = spawnWorker, sharedPath?: string,
): MeaningSearch | undefined {
  if (!search.meaningSearch) return undefined;
  const modelPath = bundledMeaningModels(program);
  const workerPath = path.join(program, 'meaning-worker.mjs');
  return startMeaningWorker({
    localPath, sharedPath, modelPath, workerPath, model: search.meaningModel, retries: control.limits.aiRetries,
  }, spawn);
}
