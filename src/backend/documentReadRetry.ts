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

// #2098 Cooldowns and counters are local. Settlement uses exhaustion only after journal replay.
export function familyReadRetries(clock: () => number) {
  type FamilyAttempt = ReadAttempt & { fingerprint: string; visible: boolean };
  const attempts = new Map<string, FamilyAttempt>();
  const failures = new Map<string, number>();
  let restartReads: Set<string> | undefined;
  function due(attempt: FamilyAttempt, now: number) {
    const policy = attempt.visible && readRetryPolicy.maxAttempts === 1
      ? { ...readRetryPolicy, maxAttempts: 2 }
      : readRetryPolicy;
    return retryDue(attempt, policy, now, Date.parse(attempt.at));
  }
  function ready(key: string, fingerprint: string, visible: boolean) {
    const attempt = attempts.get(key);
    if (!attempt) return true;
    if (attempt.fingerprint !== fingerprint || attempt.visible !== visible) {
      attempts.delete(key);
      return true;
    }
    return due(attempt, clock()).state === 'ready';
  }
  return {
    ready,
    defer(key: string, fingerprint: string, visible: boolean) {
      if (!ready(key, fingerprint, visible)) return;
      const next = (attempts.get(key)?.tries ?? 0) + 1;
      // A component can still need a retry when separate files fail on different rounds.
      const tries = visible ? Math.min(next, Math.max(1, readRetryPolicy.maxAttempts - 1)) : next;
      attempts.set(key, { tries, at: new Date(clock()).toISOString(), fingerprint, visible });
    },
    exhausted(fingerprint: string) {
      const tries = (failures.get(fingerprint) ?? 0) + 1;
      failures.set(fingerprint, tries);
      return tries >= readRetryPolicy.maxAttempts;
    },
    readOk: (fingerprint: string) => failures.delete(fingerprint),
    restartReads(failures: ReadonlyMap<string, boolean>) {
      return restartReads ??= new Set(failures.keys());
    },
    keep(keys: ReadonlySet<string>) {
      for (const key of attempts.keys()) if (!keys.has(key)) attempts.delete(key);
    },
    clear: (key: string) => attempts.delete(key),
    deadline() {
      const now = clock();
      let wakeAt: number | undefined;
      for (const attempt of attempts.values()) {
        const decision = due(attempt, now);
        if (decision.state === 'waiting') wakeAt = Math.min(wakeAt ?? Infinity, decision.wakeAt);
      }
      return wakeAt;
    },
  };
}
