import { currentStopSignal } from './signInToken';
import { stopCut } from './stopCut';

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
 * The wait before a connector's retry. A stop ends it, and the call with it: the wait saw the stop, so it throws the
 * stop's cut (`stopCut`) and no attempt follows. A cleanup DELETE is not stopped: it still goes out after a stop, with
 * its full waits, so a stopped upload is removed (#2009). A test can inject its own wait.
 */
export const retryWaitFor = (method?: string, injected?: (ms: number) => Promise<void>) =>
  injected ?? (method === 'DELETE' ? sleep : retryUnlessStopped);

/** Waits `ms` before a retry, unless the stop in force ends the wait: then it throws the stop's cut. */
async function retryUnlessStopped(ms: number): Promise<void> {
  await sleepUnlessStopped(ms);
  const stop = currentStopSignal();
  if (stop?.aborted) throw stopCut(undefined, stop.reason);
}

/** Wait on the global clock without holding the process open when ref is false. */
export function sleep(ms: number, ref = true): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!ref) timer.unref?.();
  });
}
