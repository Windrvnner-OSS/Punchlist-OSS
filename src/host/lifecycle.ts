import type { Time } from '../app/storeTime';
import { composeBackend, type Backend, type BackendOptions } from '../backend/compose';
import { nodeFolder } from '../backend/nodeFolder';
import { windowLocal } from '../backend/windowLocal';
import { folderKeeper } from '../desktop/host';
import { failedWith, ok, resultValue, unavailable, type Result } from '../domain/result';
import type { AiSignIn } from '../ports';
import type { Install } from './install';
import { createFolderRuntime, type FolderRuntime, type StoreServices } from './runtime';

export interface HostOptions {
  install: Install;
  backendOptions(folder: string, person: string | null): BackendOptions;
  storeServices(backend: Backend): StoreServices;
  signin?: AiSignIn;
  time?: Time;
}

type RuntimeListener = (runtime: FolderRuntime | null, settled?: boolean) => void;

export interface RunningHost {
  active(): FolderRuntime | null;
  onRuntime(listener: RuntimeListener): () => void;
  accept<T>(work: (runtime: FolderRuntime) => Promise<Result<T>>, signal?: AbortSignal): Promise<Result<T>>;
  /** Folder switches through this host are exercised only by the test harness (#1739). */
  changeFolder(path: string): Promise<Result<void>>;
  close(): Promise<void>;
}

export async function startHost(options: HostOptions): Promise<Result<RunningHost>> {
  const { install, backendOptions, storeServices, signin, time } = options;
  const local = windowLocal(nodeFolder(install.windowPath), (message) => process.stderr.write(`${message}\n`));
  let startupError: unknown;
  const listeners = new Set<RuntimeListener>();
  const keeper = folderKeeper<FolderRuntime>({
    localPath: install.places().localPath,
    async startReady(folder, from) {
      const backend = composeBackend(backendOptions(folder, from?.backend.person() ?? null));
      try {
        const services = { ...storeServices(backend), ...(signin ? { signin } : {}), local };
        return createFolderRuntime(folder, backend, services, time);
      } catch (error) {
        await backend.close().catch(() => undefined);
        startupError = error;
        throw error;
      }
    },
    async ready(runtime) {
      try {
        resultValue(await runtime.ready());
      } catch (error) {
        startupError = error;
        throw error;
      }
    },
    changed: (runtime) => {
      for (const listener of listeners) listener(runtime);
    },
  });
  if (!await keeper.openReady()) {
    await keeper.drain();
    return failedWith('Could not start the test host', startupError ?? keeper.state().missing ?? 'No saved folder');
  }
  let stopping = false;
  const active = () => stopping ? null : keeper.backend();
  return ok<RunningHost>({
    active,
    onRuntime(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async accept(work, signal) {
      const runtime = active();
      if (!runtime || signal?.aborted) return unavailable('The test host cannot accept this request.');
      return runtime.accept(() => work(runtime));
    },
    async changeFolder(path) {
      const result = await keeper.use(path);
      if (!result.ok && !active()) {
        for (const listener of listeners) listener(null, true);
      }
      return result;
    },
    close() {
      stopping = true;
      return keeper.drain();
    },
  });
}
