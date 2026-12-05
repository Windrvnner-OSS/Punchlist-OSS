import { on } from 'node:events';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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

/** Where a meaning engine reads its models from, and its worker program (beside the caller's bundle when absent). */
export interface MeaningFolders { modelPath: string; workerPath?: string }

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

const RESPAWN_DELAY_MS = 100;
const CLOSE_TIMEOUT_MS = 1_000;
const workerStopped = () => new Error('The meaning search worker stopped.');
const searchClosed = () => new Error('Meaning search is closed.');

class WorkerConnection {
  private readonly pending = new Map<number, WaitingCall>();
  private readonly exited: Promise<void>;
  private nextId = 0;
  private stopped?: Error;
  private drained?: () => void;

  constructor(private readonly worker: Worker) {
    worker.on('message', (reply: MeaningReply) => {
      const call = this.pending.get(reply.id);
      if (!call) return;
      this.pending.delete(reply.id);
      if ('error' in reply) call.reject(new Error(reply.error));
      else call.resolve(reply.value);
      if (!this.pending.size) this.drained?.();
    });
    worker.on('error', () => this.stop(workerStopped()));
    this.exited = new Promise<void>((resolve) => {
      worker.once('exit', () => {
        this.stop(workerStopped());
        resolve();
      });
    });
  }

  get alive(): boolean {
    return !this.stopped;
  }

  private stop(error: Error): void {
    this.stopped ??= error;
    for (const call of this.pending.values()) call.reject(this.stopped);
    this.pending.clear();
    this.drained?.();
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    try {
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
      });
      closed = await Promise.race([this.closeGracefully(), timeout]);
    } finally {
      clearTimeout(timer);
      if (!closed) {
        this.stop(searchClosed());
        await this.worker.terminate();
      }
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

export function startMeaningWorker(options: MeaningWorkerOptions, spawn = spawnWorker): MeaningSearch {
  let connection: WorkerConnection | undefined;
  let closing: Promise<void> | undefined;
  let started = false;
  let respawns = 0;
  let replacement: Promise<WorkerConnection> | undefined;

  const connect = () => {
    started = true;
    connection = new WorkerConnection(spawn(options));
    return connection;
  };

  const respawn = async () => {
    try {
      await sleep(RESPAWN_DELAY_MS);
      if (closing) throw searchClosed();
      respawns++;
      return connect();
    } finally {
      replacement = undefined;
    }
  };

  const request = async <T>(call: MeaningRequest): Promise<T> => {
    if (closing) throw searchClosed();
    if (connection?.alive) return connection.request<T>(call);
    if (!started) return connect().request<T>(call);
    if (!replacement && respawns >= options.retries) throw workerStopped();
    const next = await (replacement ??= respawn());
    if (closing) throw searchClosed();
    return next.request<T>(call);
  };

  return {
    needs: (dealId, docId) => request({ kind: 'needs', dealId, docId }),
    async put(dealId, docId, batches) {
      await sendDocument(batches, (port) => request({ kind: 'put', dealId, docId, port }));
      respawns = 0;
    },
    cover: (dealId, coverage) => request({ kind: 'cover', dealId, coverage }),
    async rank(dealId, query, docIds): Promise<MeaningRanking> {
      try {
        const ranked = await request<MeaningRanking>({ kind: 'rank', dealId, query, docIds });
        if (ranked.result.ok) respawns = 0;
        return ranked;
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

/** Where the meaning models and worker are: the installed app's resources, or the repository's vendor folder. */
export function desktopMeaningFolders(appPath: string, resources: string | undefined): MeaningFolders {
  return {
    modelPath: resources ? path.join(resources, 'meaning-models') : path.join(appPath, 'vendor', 'meaning-models'),
    workerPath: resources && path.join(resources, 'app.asar.unpacked', 'dist-desktop', 'meaning-worker.mjs'),
  };
}

/** The meaning engine on this PC, or none when the control file turns meaning search off. */
export function localMeaning(
  localPath: string, folders: MeaningFolders,
  search: Pick<Control['search'], 'meaningSearch' | 'meaningModel'> = control.search, spawn = spawnWorker,
): MeaningSearch | undefined {
  if (!search.meaningSearch) return undefined;
  return startMeaningWorker({
    localPath, ...folders, model: search.meaningModel, retries: control.limits.aiRetries,
  }, spawn);
}

export function desktopMeaning(
  localPath: string, appPath: string, resources: string | undefined,
  search: Pick<Control['search'], 'meaningSearch' | 'meaningModel'> = control.search, spawn = spawnWorker,
): MeaningSearch | undefined {
  return localMeaning(localPath, desktopMeaningFolders(appPath, resources), search, spawn);
}
