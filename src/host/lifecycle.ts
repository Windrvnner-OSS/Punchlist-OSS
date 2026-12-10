import type { Time } from '../app/storeTime';
import type { TokenHolder } from '../backend/signInToken';
import { composeBackend, HOST_STOPPING, type Backend, type BackendOptions } from '../backend/compose';
import { nodeFolder } from '../backend/nodeFolder';
import { hostPreferences } from '../backend/hostPreferences';
import { folderKeeper, settingsProblem } from './folderKeeper';
import { failedWith, ok, resultValue, type Result } from '../domain/result';
import type { AiSignIn, SharedPlace } from '../ports';
import { hostFolderRequests, hostPlace, teamFolderProblem } from './hostPlace';
import type { Install } from './install';
import { createFolderRuntime, type FolderRuntime, type StoreServices } from './runtime';
import { onStop } from '../backend/stopped';
import { otherPrivateRoots, savedSharedFolderProblem } from './platform';
import { noted } from '../ports/errorNotes';

interface HostOptions {
  install: Install;
  backendOptions(folder: string, person: string | null): BackendOptions;
  storeServices(backend: Backend, storageRoots: readonly string[]): StoreServices;
  signin?: AiSignIn;
  holder?: TokenHolder;
  time?: Time;
  /** Start with no runtime when no folder is saved, so setup runs first (#1739); a broken saved folder still fails. */
  allowNoFolder?: true;
}

export interface RunningHost {
  active(): FolderRuntime | null;
  /** The folder service that works with or without a running runtime. */
  place: SharedPlace;
  /** True only on a fresh install: the host allows no folder and none has been saved yet. */
  inSetup(): boolean;
  accept<T>(
    work: (runtime: FolderRuntime) => Promise<Result<T>>, signal?: AbortSignal, onPause?: () => void,
  ): Promise<Result<T>>;
  /** Send a reply, then return the outcome of any folder switch the reply acknowledged (#1739). */
  withReply(send: () => Promise<boolean>): Promise<Result<void>>;
  changeFolder(path: string): Promise<Result<void>>;
  /**
   * The host's stop fires (#2009): requests end, and so does the active runtime's long work, without waiting for
   * either. `stop host` calls it before it waits for the replies in flight; `close` fires it too.
   */
  stop(): void;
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
  if (unreadable) return failedWith('Could not start the Punchlist host', unreadable);
  const opened = await keeper.openReady();
  const noFolderYet = allowNoFolder && !startupError() && keeper.state().path === null;
  if (opened || noFolderYet) return ok(undefined);
  await keeper.drain();
  const reason = startupError() ?? keeper.state().missing ?? 'No saved folder';
  return failedWith('Could not start the Punchlist host', reason);
}

/**
 * Runs a command's work inside its caller's sign-in wait, which host shutdown also releases (#1739). A folder switch
 * does not: requests in flight finish on the folder they started on (#2009).
 */
function scopedAccept(
  accept: RunningHost['accept'], holder: TokenHolder | undefined, closing: AbortSignal,
): RunningHost['accept'] {
  return (run, signal, onPause) => accept((runtime) => {
    if (!signal || !holder) return run(runtime);
    return holder.withRequest(AbortSignal.any([signal, closing]), () => run(runtime), onPause);
  }, signal);
}

/** The runtime, letting go of `release` once it has closed (#2009). */
function releasedOnClose(runtime: FolderRuntime, release: () => void): FolderRuntime {
  const close = () => runtime.close().finally(release);
  return { ...runtime, close };
}

/**
 * What the host's stop does to a folder's backend and runtime: the backend's long work stops, and the runtime's
 * heartbeat is kept, because the drain still has replies and writes to finish and another PC must not take the work
 * over before it ends. A runtime opened after the stop already fired is covered by `opened`.
 */
function stopAware(stop: AbortSignal, backend: Backend) {
  let runtime: FolderRuntime | undefined;
  const release = onStop(stop, () => {
    backend.stop();
    runtime?.store.retainHeartbeat();
  });
  return {
    release,
    opened(created: FolderRuntime) {
      runtime = created;
      if (stop.aborted) created.store.retainHeartbeat();
      return created;
    },
  };
}

export async function startHost(options: HostOptions): Promise<Result<RunningHost>> {
  const { install, backendOptions, storeServices, signin, time, allowNoFolder } = options;
  const places = install.places();
  const overlap = savedSharedFolderProblem(places, install.preferencesPath);
  if (overlap) return failedWith('Could not start the Punchlist host', overlap);
  const privateRoots = otherPrivateRoots(places, install.preferencesPath);
  const local = hostPreferences(nodeFolder(install.preferencesPath), (message) => {
    noted(new Error(message), 'recovering saved preferences');
  });
  let startupError: unknown;
  let stopping = false;
  const active = (): FolderRuntime | null => stopping ? null : keeper.backend();
  const inSetup = () => allowNoFolder === true && !active() && keeper.state().path === null;
  const selectExisting = (folder: string) => keeper.use(folder, { check: teamFolderProblem });
  const requests = hostFolderRequests(active, selectExisting);

  // #1929: Only setup may create a team's first folder; a saved but unavailable folder is not setup.
  function selectTeamFolder(folder: string): Promise<Result<void>> {
    if (inSetup()) return keeper.use(folder, { create: true, check: (target) => teamFolderProblem(target, true) });
    return active() ? requests.use(folder) : selectExisting(folder);
  }

  const place = hostPlace(install, () => {
    const path = requests.pendingFolder();
    return path ? { path } : keeper.state();
  }, selectTeamFolder);
  // #2009: the host's stop: requests end, and so does the long work of every folder backend open or opening
  const closing = new AbortController();
  const keeper = folderKeeper<FolderRuntime>({
    localPath: places.localPath,
    privateRoots,
    async startReady(folder, from) {
      const config = backendOptions(folder, from?.backend.person() ?? null);
      const backend = composeBackend({ ...config, privateRoots });
      const { release, opened } = stopAware(closing.signal, backend);
      try {
        const storageRoots = [config.localPath, config.workPath, config.sharedPath, ...privateRoots];
        const services = { ...storeServices(backend, storageRoots), ...(signin ? { signin } : {}), local, place };
        return releasedOnClose(opened(createFolderRuntime(folder, backend, services, time)), release);
      } catch (error) {
        release();
        await backend.close().catch((closeError) => noted(closeError, 'closing the backend after a failed start'));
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
  });
  const started = await openOrSetup({ keeper, install, allowNoFolder, startupError: () => startupError });
  if (!started.ok) return started;
  const accept = scopedAccept(requests.accept, options.holder, closing.signal);
  // the requests' stop carries the same reason as the backends', so a stopped command says why (#2009)
  const stop = () => closing.abort(new Error(HOST_STOPPING));
  return ok<RunningHost>({
    active,
    place,
    inSetup,
    accept,
    withReply: requests.withReply,
    changeFolder: keeper.use,
    stop,
    close() {
      stopping = true;
      stop();
      return keeper.drain();
    },
  });
}
