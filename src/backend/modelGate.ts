/**
 * The gate on parallel model work: how many agent runs (and memo write-ups) go at once on this PC.
 *
 * Decision: parallel model work defaults to `limits.modelAtOnce` (4) at a time. A busy reply from the service halves
 * the limit, once for a burst of replies, and holds new starts back for the retry wait. After `CLEAN_TO_RISE` runs with
 * no busy reply the limit rises by one, no more than once a minute. A caller takes a permit with `acquire`, does its
 * own work in its own context, and gives the permit back in `finally`; the gate never starts a caller's work itself.
 */
import { control } from '../control';
import { RETRY_AFTER_MAX_MS } from './requestRetry';

/** how long new starts wait after a busy reply that named no wait */
const DEFAULT_PAUSE_MS = 2000;
/** runs with no busy reply before the limit rises by one */
const CLEAN_TO_RISE = 25;
/** the least time between a change of the limit and the next rise */
const RISE_EVERY_MS = 60_000;

export interface ModelGate {
  /** waits for a slot; the answer gives it back (once, however often it is called) */
  acquire(): Promise<() => void>;
  /** the service said it is busy; `retryAfterMs` is the wait it named, if any */
  throttled(retryAfterMs?: number): void;
  /** how many may run at once now */
  limit(): number;
}

interface Permit {
  /** the cut this run began under */
  epoch: number;
  /** `busyReplies` when it began: unchanged at its end means it met no busy reply */
  busyAtStart: number;
  returned: boolean;
}

export function createGate(o: { max: () => number; now?: () => number }): ModelGate {
  const now = o.now ?? (() => Date.now());
  const waiting: (() => void)[] = [];
  let running = 0;
  let current = Infinity;
  let epoch = 0;
  /** runs begun before the latest cut and not yet back: replies from them are the same burst */
  let burstRuns = 0;
  let busyReplies = 0;
  let clean = 0;
  let changedAt = -Infinity;
  let pausedUntil = 0;
  let wake: ReturnType<typeof setTimeout> | undefined;

  const limit = () => Math.max(1, Math.min(o.max(), current));

  function wakeAfterPause() {
    if (wake || !waiting.length) return;
    wake = setTimeout(() => { wake = undefined; start(); }, Math.max(0, pausedUntil - now()));
  }

  /** start waiting runs while there are slots and no pause */
  function start() {
    while (waiting.length && running < limit()) {
      if (now() < pausedUntil) { wakeAfterPause(); return; }
      running++;
      waiting.shift()!();
    }
  }

  function permitBack(permit: Permit) {
    if (permit.returned) return;
    permit.returned = true;
    running--;
    if (permit.epoch < epoch) burstRuns--;
    if (permit.busyAtStart === busyReplies) clean++;
    else clean = 0;
    if (clean >= CLEAN_TO_RISE && limit() < o.max() && now() - changedAt >= RISE_EVERY_MS) {
      current = limit() + 1;
      changedAt = now();
      clean = 0;
    }
    start();
  }

  return {
    limit,
    acquire() {
      return new Promise((resolve) => {
        waiting.push(() => {
          const permit: Permit = { epoch, busyAtStart: busyReplies, returned: false };
          resolve(() => permitBack(permit));
        });
        start();
      });
    },
    throttled(retryAfterMs) {
      busyReplies++;
      clean = 0;
      const wait = Math.min(retryAfterMs ?? DEFAULT_PAUSE_MS, RETRY_AFTER_MAX_MS);
      pausedUntil = Math.max(pausedUntil, now() + wait);
      if (burstRuns > 0) return;
      current = Math.max(1, Math.floor(limit() / 2));
      changedAt = now();
      epoch++;
      burstRuns = running;
    },
  };
}

/** the one gate of this PC: the connectors report busy replies to it, and parallel model work waits on it */
export const modelGate: ModelGate = createGate({ max: () => control.limits.modelAtOnce });
