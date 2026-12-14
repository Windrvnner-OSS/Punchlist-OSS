import { doubled } from './retry';

export const RETRY_AFTER_MAX_MS = 60_000;

/** The shared loop's own backoff is shortened by a random 0 to 25%; a wait the service names is never jittered. */
export const withJitter = (ms: number, random: () => number = Math.random): number => ms * (1 - random() / 4);

function busyWait(retry: number, firstMs: number, afterMs?: number, exact = false): number {
  if (afterMs === undefined) return doubled(firstMs, retry);
  return exact ? afterMs : Math.min(afterMs, RETRY_AFTER_MAX_MS);
}

/** Apply the connector's busy cap and only jitter waits the provider did not specify. */
export function retryDelay(
  result: { kind: 'busy' | 'drop'; after?: number; exact?: boolean },
  count: number, options: { firstMs: number; busyCapMs?: number }, random: () => number,
): number {
  const next = busyWait(count, options.firstMs, result.after, result.exact);
  const delay = result.kind === 'busy' ? Math.min(next, options.busyCapMs ?? next) : next;
  return result.after === undefined ? withJitter(delay, random) : delay;
}
