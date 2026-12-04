import { on } from 'node:events';
import path from 'node:path';
import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { control, type Control } from '../control';
import type { MeaningModel } from '../domain/meaningSearch';
import type { MeaningCoverage, MeaningRanking, MeaningSearch } from '../backend/meaningSearch';
import { errorText, fail } from '../domain/result';

export interface MeaningWorkerOptions {
  localPath: string;
  modelPath: string;
  model: MeaningModel;
  retries: number;
  workerPath?: string;
}

export type MeaningRequest =
  | { kind: 'needs'; dealId: string; docId: string }
  | { kind: 'put'; dealId: string; docId: string; port: MessagePort }
  | { kind: 'cover'; dealId: string; coverage: MeaningCoverage }
  | { kind: 'rank'; dealId: string; query: string; docIds: readonly string[] }
  | { kind: 'endIngestion' | 'close' };

export type MeaningReply = { id: number } & ({ value: unknown } | { error: string });

interface WaitingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

class WorkerConnection {
  private readonly pending = new Map<number, WaitingCall>();
  private nextId = 0;
  private stopped?: Error;

  constructor(private readonly worker: Worker) {
    worker.on('message', (reply: MeaningReply) => {
      const call = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if ('error' in reply) call?.reject(new Error(reply.error));
      else call?.resolve(reply.value);
    });
    worker.on('error', () => this.stop(new Error('The meaning search worker stopped.')));
    worker.on('exit', () => this.stop(new Error('The meaning search worker stopped.')));
  }

  get alive(): boolean {
    return !this.stopped;
  }

  private stop(error: Error): void {
    this.stopped ??= error;
    for (const call of this.pending.values()) call.reject(this.stopped);
    this.pending.clear();
  }

  request<T>(request: MeaningRequest): Promise<T> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        this.worker.postMessage({ id, request }, request.kind === 'put' ? [request.port] : []);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    try {
      if (this.alive && !this.pending.size) await this.request({ kind: 'close' });
    } finally {
      this.stop(new Error('Meaning search is closed.'));
      await this.worker.terminate();
    }
  }
}

const spawnWorker = (options: MeaningWorkerOptions) =>
  new Worker(options.workerPath ?? new URL('./meaning-worker.mjs', import.meta.url), { workerData: options });

export function startMeaningWorker(options: MeaningWorkerOptions, spawn = spawnWorker): MeaningSearch {
  let connection: WorkerConnection | undefined;
  let closing: Promise<void> | undefined;

  const request = async <T>(call: MeaningRequest): Promise<T> => {
    if (closing) throw new Error('Meaning search is closed.');
    if (!connection?.alive) connection = new WorkerConnection(spawn(options));
    return connection.request<T>(call);
  };

  return {
    needs: (dealId, docId) => request({ kind: 'needs', dealId, docId }),
    put: (dealId, docId, batches) => sendDocument(batches, (port) => request({ kind: 'put', dealId, docId, port })),
    cover: (dealId, coverage) => request({ kind: 'cover', dealId, coverage }),
    async rank(dealId, query, docIds): Promise<MeaningRanking> {
      try {
        return await request({ kind: 'rank', dealId, query, docIds });
      } catch (error) {
        const total = new Set(docIds).size;
        return {
          result: fail({ kind: 'failed', message: errorText(error) }),
          status: { serving: null, indexed: 0, total, unembedded: total },
        };
      }
    },
    endIngestion: () => connection?.alive ? request({ kind: 'endIngestion' }) : Promise.resolve(),
    close: () => closing ??= connection?.close() ?? Promise.resolve(),
  };
}

async function sendDocument(
  batches: AsyncIterable<readonly string[]>, send: (port: MessagePort) => Promise<void>,
): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  try {
    await Promise.all([supplyBatches(port1, batches), send(port2)]);
  } finally {
    port1.close();
    port2.close();
  }
}

async function supplyBatches(port: MessagePort, batches: AsyncIterable<readonly string[]>): Promise<void> {
  const source = batches[Symbol.asyncIterator]();
  let finished = false;
  try {
    for await (const _pull of on(port, 'message', { close: ['close'] })) {
      const next = await source.next();
      finished = !!next.done;
      port.postMessage(finished ? null : next.value);
      if (finished) return;
    }
  } finally {
    if (!finished) await source.return?.();
  }
}

export function desktopMeaning(
  localPath: string, appPath: string, resources: string | undefined,
  search: Pick<Control['search'], 'meaningSearch' | 'meaningModel'> = control.search, spawn = spawnWorker,
): MeaningSearch | undefined {
  if (!search.meaningSearch) return undefined;
  const modelPath = resources
    ? path.join(resources, 'meaning-models')
    : path.join(appPath, 'vendor', 'meaning-models');
  const workerPath = resources && path.join(resources, 'app.asar.unpacked', 'dist-desktop', 'meaning-worker.mjs');
  return startMeaningWorker({
    localPath, modelPath, workerPath, model: search.meaningModel, retries: control.limits.aiRetries,
  }, spawn);
}
