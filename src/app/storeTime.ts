/**
 * Time, as the Store owns it (#1407): a timeout, an interval and the clock. The defaults call the global timers when
 * they are asked, so a test that swaps in fake timers is followed; a test may also hand the Store its own `Time`.
 */

/** Runs a function once after `ms`; the returned function cancels it. */
export type After = (ms: number, fn: () => void, unref?: boolean) => () => void;

/** Runs a function every `ms` until the returned function cancels it. */
export type Repeat = (ms: number, fn: () => void, unref?: boolean) => () => void;

export type Time = { after: After; repeat: Repeat; now: () => number };

export const realTime: Time = {
  after: (ms, fn, unref) => {
    const timer = setTimeout(fn, ms);
    if (unref) (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
  repeat: (ms, fn, unref) => {
    const timer = setInterval(fn, ms);
    if (unref) (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  },
  now: () => Date.now(),
};
