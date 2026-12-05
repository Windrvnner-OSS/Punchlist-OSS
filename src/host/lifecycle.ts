import type { Time } from '../app/storeTime';
import { composeBackend, type Backend, type BackendOptions } from '../backend/compose';
import { nodeFolder } from '../backend/nodeFolder';
import { windowLocal } from '../backend/windowLocal';
import { folderKeeper } from '../desktop/host';
import { settingsProblem } from '../desktop/folderKeeper';
import { failedWith, ok, resultValue, type Result } from '../domain/result';
import type { AiSignIn, SharedPlace } from '../ports';
import { hostFolderRequests, hostPlace, teamFolderProblem } from './hostPlace';
import type { Install } from './install';
import { createFolderRuntime, type FolderRuntime, type StoreServices } from './runtime';

export interface HostOptions {
  install: Install;
  backendOptions(folder: string, person: string | null): BackendOptions;
  storeServices(backend: Backend): StoreServices;
  signin?: AiSignIn;
  time?: Time;
  /** Start with no runtime when no folder is saved, so setup runs first (#1739); a broken saved folder still fails. */
  allowNoFolder?: true;
}

type RuntimeListener = (runtime: FolderRuntime | null, settled?: boolean) => void;

export interface RunningHost {
  active(): FolderRuntime | null;
  /** The folder service that works with or without a running runtime. */
  place: SharedPlace;
  /** True only on a fresh install: the host allows no folder and none has been saved yet. */
  inSetup(): boolean;
  onRuntime(listener: RuntimeListener): () => void;
  accept<T>(work: (runtime: FolderRuntime) => Promise<Result<T>>, signal?: AbortSignal): Promise<Result<T>>;
  /** Send a reply, then return the outcome of any folder switch the reply acknowledged (#1739). */
  withReply(send: () => Promise<boolean>): Promise<Result<void>>;
  changeFolder(path: string): Promise<Result<void>>;
  close(): Promise<void>;
}

type Keeper = ReturnType<typeof folderKeeper<FolderRuntime>>;

/**
 * Open the saved folder. With `allowNoFolder`, a fresh install with nothing saved starts with no runtime so setup runs
 * first (#1739); unreadable saved settings and a broken saved folder still stop the start.
 */
async function openOrSetup(
  { keeper, install, allowNoFolder, startupError }:
  { keeper: Keeper; install: Install; allowNoFolder?: true; startupError: () => unknown },
): Promise<Result<void>> {
  const unreadable = allowNoFolder ? settingsProblem(install.places().localPath) : null;
  if (unreadable) return failedWith('Could not start the test host', unreadable);
  const opened = await keeper.openReady();
  const noFolderYet = allowNoFolder && !startupError() && keeper.state().path === null;
  if (opened || noFolderYet) return ok(undefined);
  await keeper.drain();
  return failedWith('Could not start the test host', startupError() ?? keeper.state().missing ?? 'No saved folder');
}

export async function startHost(options: HostOptions): Promise<Result<RunningHost>> {
  const { install, backendOptions, storeServices, signin, time, allowNoFolder } = options;
  const local = windowLocal(nodeFolder(install.windowPath), (message) => process.stderr.write(`${message}\n`));
  let startupError: unknown;
  let stopping = false;
  const listeners = new Set<RuntimeListener>();
  const active = (): FolderRuntime | null => stopping ? null : keeper.backend();
  const requests = hostFolderRequests(active, (folder) => changeFolder(folder, teamFolderProblem));
  const place = hostPlace(install, () => {
    const path = requests.pendingFolder();
    return path ? { path } : keeper.state();
  }, (folder) => active() ? requests.use(folder) : changeFolder(folder, teamFolderProblem));
  const keeper = folderKeeper<FolderRuntime>({
    localPath: install.places().localPath,
    async startReady(folder, from) {
      const backend = composeBackend(backendOptions(folder, from?.backend.person() ?? null));
      try {
        const services = { ...storeServices(backend), ...(signin ? { signin } : {}), local, place };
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
  const started = await openOrSetup({ keeper, install, allowNoFolder, startupError: () => startupError });
  if (!started.ok) return started;
  async function changeFolder(path: string, existing?: typeof teamFolderProblem): Promise<Result<void>> {
    const result = await keeper.use(path, existing);
    if (!result.ok && !active()) {
      for (const listener of listeners) listener(null, true);
    }
    return result;
  }

  return ok<RunningHost>({
    active,
    place,
    inSetup: () => allowNoFolder === true && !active() && keeper.state().path === null,
    accept: requests.accept,
    withReply: requests.withReply,
    changeFolder,
    onRuntime(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      stopping = true;
      return keeper.drain();
    },
  });
}
