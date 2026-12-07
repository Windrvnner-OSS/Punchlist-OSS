import { currentStopSignal } from './signInToken';

/**
 * Wait on the global clock without holding the process open when ref is false. A wait inside a stopped request ends
 * at once, so a retry's backoff does not outlast the stop; the attempt after it then ends as stopped (#2009).
 */
export function sleep(ms: number, ref = true): Promise<void> {
  return new Promise<void>((resolve) => {
    const stop = currentStopSignal();
    const finish = () => {
      clearTimeout(timer);
      stop?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (!ref) timer.unref?.();
    if (stop?.aborted) finish();
    else stop?.addEventListener('abort', finish, { once: true });
  });
}
