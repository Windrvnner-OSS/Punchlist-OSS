import { control } from '../control';

export type ReadAttempt = { tries: number; at: string };
export type ReadRetryPolicy = { maxAttempts: number; baseDelayMs: number };
export type ReadRetryDecision = { state: 'ready' } | { state: 'waiting'; wakeAt: number } | { state: 'exhausted' };

export const readRetryPolicy: ReadRetryPolicy = {
  get maxAttempts() { return control.limits.describeTries; },
  get baseDelayMs() { return control.timings.describeRest; },
};

/** #434: Use the peer's clock only within the bounds of the locally observed attempt. */
export function retryDue(
  attempt: ReadAttempt | undefined, policy: ReadRetryPolicy, now: number, firstSeenAt: number,
): ReadRetryDecision {
  if (!attempt) return { state: 'ready' };
  if (attempt.tries >= policy.maxAttempts) return { state: 'exhausted' };
  const rest = policy.baseDelayMs * 5 ** (attempt.tries - 1);
  const at = Date.parse(attempt.at);
  const wakeAt = at >= firstSeenAt - rest ? Math.min(at, firstSeenAt) + rest : firstSeenAt + rest;
  return now >= wakeAt ? { state: 'ready' } : { state: 'waiting', wakeAt };
}
