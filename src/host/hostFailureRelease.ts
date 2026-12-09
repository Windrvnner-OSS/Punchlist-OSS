import { errorChainText } from '../domain/result';
import { clearStarting, markStarting, type HostEventLog } from './hostLog';

interface FailureRelease {
  localFolder: string;
  lifecycle: { stopping(): boolean; release(): Promise<void> };
  log: HostEventLog;
  /** The error that failed the start, written to the log before anything that could stall. */
  error: unknown;
}

/**
 * #1739: Release ownership before the original setup failure is reported. The release runs through the lifecycle
 * owner: inside the host's one stop deadline, and as the host's one drain, so a signal arriving meanwhile does not
 * start a second one.
 */
export async function releaseAfterFailure({ localFolder, lifecycle, log, error }: FailureRelease) {
  log.event('startFailed', { cause: errorChainText(error) });
  // A shutdown already draining (a signal raced this failure) releases the endpoint itself and ends the host, and a
  // signal that arrives during the release ends the host at once, as a second signal does. The mark stays when the
  // release stalls (the deadline ends the host), so the next launcher can recover it; a release that throws has logged
  // why, and its mark goes.
  if (lifecycle.stopping()) return;
  await lifecycle.release();
  clearStarting(localFolder, process.pid);
}

interface MarkedStart<T> {
  localFolder: string;
  start: () => Promise<T>;
  log: HostEventLog;
  lifecycle: { arm(): void };
}

/**
 * Run the backend start under the start mark. Only a host that owns the endpoint marks it, and one that never becomes
 * ready leaves the mark for the next launcher (`wedgedStart`). A start that fails writes its error to the log and
 * starts the host's stop deadline, because the endpoint is released after this and that release must not hang.
 */
export async function markedStart<T>({ localFolder, start, log, lifecycle }: MarkedStart<T>): Promise<T> {
  markStarting(localFolder, new Date());
  try {
    return await start();
  } catch (error) {
    log.event('startFailed', { cause: errorChainText(error) });
    lifecycle.arm();
    clearStarting(localFolder, process.pid);
    throw error;
  }
}
