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

/** Wait on the global clock without holding the process open when ref is false. */
export function sleep(ms: number, ref = true): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!ref) timer.unref?.();
  });
}
