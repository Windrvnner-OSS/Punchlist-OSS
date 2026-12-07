import { currentStopSignal } from './signInToken';

/**
 * `sleep` that ends at once when the command it serves is stopped (#2009). Only for the wait before a retry, whose next
 * attempt the stop then refuses: a loop that waits and polls would spin on it.
 */
export function sleepUnlessStopped(ms: number, ref = true): Promise<void> {
  const stop = currentStopSignal();
  if (!stop) return sleep(ms, ref);
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      stop.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (!ref) timer.unref?.();
    if (stop.aborted) finish();
    else stop.addEventListener('abort', finish, { once: true });
  });
}

/**
 * The wait before a retry. A stop ends it, except for a cleanup DELETE: that still goes out after a stop, with its full
 * waits, so a stopped upload is removed (#2009). A test can inject its own wait.
 */
export const retryWaitFor = (method?: string, injected?: (ms: number) => Promise<void>) =>
  injected ?? (method === 'DELETE' ? sleep : sleepUnlessStopped);

/** Wait on the global clock without holding the process open when ref is false. */
export function sleep(ms: number, ref = true): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!ref) timer.unref?.();
  });
}
