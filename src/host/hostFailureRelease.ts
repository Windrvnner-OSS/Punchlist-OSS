import { errorChainText } from '../domain/result';
import { clearStarting, type HostEventLog } from './hostLog';
import type { Teardown } from './processLifecycle';

interface FailureRelease {
  localFolder: string;
  lifecycle: { stopping(): boolean; arm(): void; step(name: string): void };
  log: HostEventLog;
  teardown: Teardown;
}

/**
 * #1739: Release ownership before the original setup failure is reported. The release runs inside the host's one stop
 * deadline, so a release that stalls ends the host (exit 1, the log naming the step) instead of holding the endpoint.
 */
export async function releaseAfterFailure({ localFolder, lifecycle, log, teardown }: FailureRelease) {
  // A shutdown already draining (a signal raced this failure) releases the endpoint itself. The mark stays until
  // the endpoint is released, so a release that stalls can still be recovered by the next launcher.
  if (!lifecycle.stopping()) {
    lifecycle.arm();
    await teardown(lifecycle.step).catch((teardownError) => {
      log.event('teardownFailed', { cause: errorChainText(teardownError) });
    });
  }
  clearStarting(localFolder, process.pid);
}
