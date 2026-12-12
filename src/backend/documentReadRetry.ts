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

// #2098 Family attempts are local to a component and never enter the shared journal.
export function familyReadRetries(clock: () => number) {
  const attempts = new Map<string, ReadAttempt & { fingerprint: string; visible: boolean }>();
  function ready(key: string, fingerprint: string, visible: boolean) {
    const attempt = attempts.get(key);
    if (!attempt) return true;
    if (attempt.fingerprint !== fingerprint || attempt.visible !== visible) {
      attempts.delete(key);
      return true;
    }
    return retryDue(attempt, readRetryPolicy, clock(), Date.parse(attempt.at)).state === 'ready';
  }
  return {
    ready,
    defer(key: string, fingerprint: string, visible: boolean) {
      if (!ready(key, fingerprint, visible)) return;
      const tries = (attempts.get(key)?.tries ?? 0) + 1;
      attempts.set(key, { tries, at: new Date(clock()).toISOString(), fingerprint, visible });
    },
    keep(keys: ReadonlySet<string>) {
      for (const key of attempts.keys()) if (!keys.has(key)) attempts.delete(key);
    },
    clear: (key: string) => attempts.delete(key),
    deadline() {
      const now = clock();
      let wakeAt: number | undefined;
      for (const attempt of attempts.values()) {
        const due = retryDue(attempt, readRetryPolicy, now, Date.parse(attempt.at));
        if (due.state === 'waiting') wakeAt = Math.min(wakeAt ?? Infinity, due.wakeAt);
      }
      return wakeAt;
    },
  };
}
