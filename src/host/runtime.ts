import { Store } from '../app/store';
import { applyBackgroundAgentMemory, retainRefusedMemory } from '../app/agentMemory';
import { startUnattended } from '../app/unattended';
import { StoreLifetime } from '../app/storeLifetime';
import { realTime, type After, type Time } from '../app/storeTime';
import { systemClock, ulidIds } from '../adapters/runtime';
import { csvCodec } from '../adapters/spreadsheet';
import type { Backend } from '../backend/compose';
import { withoutSignInRequest } from '../backend/signInToken';
import { checkExportPath, writeFileAtPath } from '../backend/exportFile';
import { fail, ok, type Result } from '../domain/result';
import { startTrim } from './platform';
import type { Services } from '../ports';
import { whenSettled } from '../domain/errors';

export type StoreServices = Omit<Services, 'local'>;

export function hostServices(backend: Backend, storageRoots: readonly string[] = []): StoreServices {
  return {
    repo: backend.repo,
    ai: backend.ai,
    docs: backend.docs,
    sheets: backend.sheets ?? csvCodec,
    qaLogs: backend.qaLogs,
    failures: backend.failures,
    session: backend.session,
    conversations: backend.conversations,
    fs: {
      checkPath: (path) => checkExportPath(path, storageRoots),
      writePath: (path, bytes) => writeFileAtPath(path, bytes, storageRoots),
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
  ready(): Promise<Result<void>>;
  accept<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Store watcher timers are host work even if a public request schedules them.
function watcherTime(time: Time): Time {
  const background = (schedule: After): After =>
    (ms, callback, unref) => schedule(ms, () => withoutSignInRequest(callback), unref);
  return { ...time, after: background(time.after), repeat: background(time.repeat) };
}

export function createFolderRuntime(
  folder: string, backend: Backend, services: Services, time: Time = realTime,
): FolderRuntime {
  const store = new Store({ ...services }, undefined, { time: watcherTime(time), stopping: backend.stopping });
  // No pointer rests on a notice here, so a notice stays until it is dismissed or run (#1739).
  store.holdToasts();
  const work = new StoreLifetime(time);
  const retirement = new AbortController();
  let readiness: Promise<Result<void>> | undefined;
  let closing: Promise<void> | undefined;
  const stopUnattended = startUnattended(store);
  let stopTrim: (() => void) | undefined;
  let stopSignInWatch: (() => void) | undefined;

  // #1739: Register admitted work before it can invoke a service or enter a Store queue.
  const accept = <T>(run: () => Promise<T>) => work.track(Promise.resolve().then(run));
  backend.onBackgroundMemory?.((dealId, result) => {
    const person = store.get().user?.name;
    return accept(() => store.detached(() => applyBackgroundAgentMemory(store, dealId, result, person)));
  });

  retainRefusedMemory(store, (dealId, changes) => backend.ai.retainMemory(dealId, changes));

  async function boot(): Promise<Result<void>> {
    await store.boot();
    const { stage, error } = store.get().boot;
    if (stage !== 'ready') {
      return fail({ kind: 'failed', message: error ?? 'The Store could not start.' });
    }
    stopTrim = startTrim({ trim: () => accept(() => backend.trim()) });
    // Decision (#1739): a sign-in after an unsigned start loads the models and the person's name
    stopSignInWatch = store.watchSignIn();
    return ok(undefined);
  }

  async function teardown() {
    store.retainHeartbeat();
    try {
      if (readiness) await whenSettled(readiness);
      stopSignInWatch?.();
      stopTrim?.();
      stopUnattended();
      const quiescing = store.quiesce();
      await work.drain();
      retirement.abort();
      await quiescing;
      // #1739: Admitted work can track a final write after the first Store drain completes.
      await store.quiesce();
      await backend.drain();
    } finally {
      retirement.abort();
      try {
        store.closing();
      } finally {
        store.dispose();
        await backend.close();
      }
    }
  }

  return {
    folder, backend, store, accept, retired: retirement.signal,
    ready: () => readiness ??= boot(),
    close: () => closing ??= teardown(),
  };
}
