import { randomUUID } from 'node:crypto';
import { createHostChanges, type ViewChange, type ViewSnapshot } from '../app/hostChanges';
import { Store } from '../app/store';
import { startUnattended } from '../app/unattended';
import { StoreLifetime } from '../app/storeLifetime';
import { realTime, type Time } from '../app/storeTime';
import { systemClock, ulidIds } from '../adapters/mocks';
import { csvCodec } from '../adapters/spreadsheet';
import type { Backend } from '../backend/compose';
import { checkExportPath, writeFileAtPath } from '../backend/exportFile';
import { fail, ok, type Result } from '../domain/result';
import { serve, startTrim } from '../desktop/host';
import type { Services } from '../ports';

export type StoreServices = Omit<Services, 'local'>;

export function hostServices(backend: Backend): StoreServices {
  return {
    repo: backend.repo,
    ai: backend.ai,
    docs: backend.docs,
    sheets: backend.sheets ?? csvCodec,
    qaLogs: backend.qaLogs,
    session: backend.session,
    conversations: backend.conversations,
    fs: {
      pickFolders: null,
      pathFor: null,
      checkPath: checkExportPath,
      writePath: writeFileAtPath,
    },
    clock: systemClock,
    ids: ulidIds,
  };
}

export interface FolderRuntime {
  folder: string;
  backend: Backend;
  store: Store;
  retired: AbortSignal;
  bridge: ReturnType<typeof serve>;
  attachView(send: (change: ViewChange) => void): { snapshot: ViewSnapshot; dispose(): void };
  snapshot(): ViewSnapshot;
  ready(): Promise<Result<void>>;
  accept<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createFolderRuntime(
  folder: string, backend: Backend, services: Services, time: Time = realTime,
): FolderRuntime {
  const store = new Store({ ...services }, undefined, { time });
  const view = createHostChanges(store, randomUUID());
  const work = new StoreLifetime(time);
  const retirement = new AbortController();
  let readiness: Promise<Result<void>> | undefined;
  let closing: Promise<void> | undefined;
  const stopUnattended = startUnattended(store);
  let stopTrim: (() => void) | undefined;
  let stopSignInWatch: (() => void) | undefined;

  // #1739: Register admitted work before it can invoke a service or enter a Store queue.
  const accept = <T>(run: () => Promise<T>) => work.track(Promise.resolve().then(run));

  async function boot(): Promise<Result<void>> {
    await store.boot();
    const { stage, error } = store.get().boot;
    if (stage !== 'ready') return fail({ kind: 'failed', message: error ?? 'The Store could not start.' });
    stopTrim = startTrim({ trim: () => accept(() => backend.trim()) });
    // Decision (#1739): as in the window, a sign-in after an unsigned start loads the models and the person's name
    stopSignInWatch = store.watchSignIn();
    return ok(undefined);
  }

  async function teardown() {
    retirement.abort();
    view.dispose();
    store.retainHeartbeat();
    try {
      await readiness?.catch(() => undefined);
      stopSignInWatch?.();
      stopTrim?.();
      stopUnattended();
      const quiescing = store.quiesce();
      await work.drain();
      await quiescing;
      // #1739: Admitted work can track a final write after the first Store drain completes.
      await store.quiesce();
      await backend.drain();
    } finally {
      try {
        store.closing();
      } finally {
        store.dispose();
        await backend.close();
      }
    }
  }

  const { repo, ai, docs, sheets, qaLogs, session, conversations } = backend;
  try {
    return {
      folder, backend, store, accept, retired: retirement.signal,
      attachView: view.attachView, snapshot: view.snapshot,
      bridge: serve({ repo, ai, docs, sheets, qaLogs, session, conversations }),
      ready: () => readiness ??= boot(),
      close: () => closing ??= teardown(),
    };
  } catch (error) {
    // #1739: Store construction has already subscribed to repository changes.
    view.dispose();
    stopUnattended();
    store.dispose();
    throw error;
  }
}
