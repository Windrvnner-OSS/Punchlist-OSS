import type { Time } from '../app/storeTime';
import type { TokenHolder } from '../backend/signInToken';
import { composeBackend, HOST_STOPPING, type Backend, type BackendOptions } from '../backend/compose';
import { nodeFolder } from '../backend/nodeFolder';
import { hostPreferences } from '../backend/hostPreferences';
import { folderKeeper, settingsProblem } from './folderKeeper';
import { failedWith, ok, resultValue, type Result } from '../domain/result';
import type { AiSignIn, SharedPlace } from '../ports';
import { hostFolderRequests, hostPlace, teamFolderProblem, type FolderReply } from './hostPlace';
import type { Install } from './install';
import { createFolderRuntime, type FolderRuntime, type StoreServices } from './runtime';
import { onStop } from '../backend/stopped';
import { otherPrivateRoots } from './platform';
import { noted } from '../ports/errorNotes';

interface HostOptions {
  install: Install;
  /** #2175: Only an exclusive install owner can ignore heartbeats left before startup. */
  ownsInstall?: boolean;
  backendOptions(folder: string, person: string | null): BackendOptions;
  storeServices(backend: Backend, storageRoots: readonly string[]): StoreServices;
  signin?: AiSignIn;
  holder?: TokenHolder;
  time?: Time;
  /** Allow setup on a fresh install with no saved folder (#1739). A saved overlap always starts in setup (#2108). */
  allowNoFolder?: true;
}

export interface RunningHost {
  active(): FolderRuntime | null;
  /** The folder service that works with or without a running runtime. */
  place: SharedPlace;
  /** No runtime because the folder is not set or the saved choice overlaps private storage. */
  inSetup(): boolean;
  accept<T>(
    work: (runtime: FolderRuntime) => Promise<Result<T>>, signal?: AbortSignal, onPause?: () => void,
  ): Promise<Result<T>>;
  /** Dispatch and finalize any reserved folder switch before replying (#1739). */
  withReply<T>(dispatch: () => Promise<Result<Result<T>>>, signal: AbortSignal): Promise<FolderReply<T>>;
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
 * Open the saved folder, or start in setup if the caller allows no runtime. Unreadable settings and a saved
 * folder that is unavailable for reasons other than overlap still stop startup.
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

function runtimeStarter(
  { backendOptions, storeServices, signin, time }: HostOptions,
  local: ReturnType<typeof hostPreferences>, place: SharedPlace, privateRoots: readonly string[],
  stop: AbortSignal, failed: (error: unknown) => void,
) {
  return async (folder: string, from: FolderRuntime | null) => {
    const config = backendOptions(folder, from?.backend.person() ?? null);
    const backend = composeBackend({ ...config, privateRoots });
    const { release, opened } = stopAware(stop, backend);
    try {
      const storageRoots = [config.localPath, config.workPath, config.sharedPath, ...privateRoots];
      const services = { ...storeServices(backend, storageRoots), ...(signin ? { signin } : {}), local, place };
      return releasedOnClose(opened(createFolderRuntime(folder, backend, services, time)), release);
    } catch (error) {
      release();
      await backend.close().catch((closeError) => noted(closeError, 'closing the backend after a failed start'));
      failed(error);
      throw error;
    }
  };
}

function reportRecoveredPreferences(message: string): void {
  noted(new Error(message), 'recovering saved preferences');
}

export async function startHost(options: HostOptions): Promise<Result<RunningHost>> {
  const { install, allowNoFolder, ownsInstall = false } = options;
  const places = install.places();
  const privateRoots = otherPrivateRoots(places, install.preferencesPath);
  const local = hostPreferences(nodeFolder(install.preferencesPath), reportRecoveredPreferences, ownsInstall);
  let startupError: unknown;
  const recordStartupError = (error: unknown) => { startupError = error; };
  let stopping = false;
  const active = (): FolderRuntime | null => stopping ? null : keeper.backend();
  const inSetup = () => setupAllowed === true && !active() && keeper.state().path === null;
  const selectExisting = (folder: string) => keeper.use(folder, { check: teamFolderProblem });
  const requests = hostFolderRequests(active, selectExisting);

  // #1929: Only setup may create a team's first folder.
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
    startReady: runtimeStarter(options, local, place, privateRoots, closing.signal, recordStartupError),
    async ready(runtime) {
      try {
        resultValue(await runtime.ready());
      } catch (error) {
        recordStartupError(error);
        throw error;
      }
    },
  });
  const saved = keeper.state();
  const setupAllowed = saved.path === null && saved.missing !== undefined ? true : allowNoFolder;
  const started = await openOrSetup({ keeper, install, allowNoFolder: setupAllowed, startupError: () => startupError });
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
