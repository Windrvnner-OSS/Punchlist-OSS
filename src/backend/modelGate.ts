/**
 * Adaptive concurrency for provider calls and model jobs (#1996, #2009).
 *
 * Decision: parallel model work defaults to `limits.modelAtOnce` (4) at a time. A busy reply from the service halves
 * the limit, once for a burst of replies, and holds new calls back for the retry wait. After `CLEAN_TO_RISE` model
 * jobs with no busy reply the limit rises by one, no more than once a minute. A caller takes a permit with
 * `acquire`, does its work in its own context, and gives the permit back in `finally`. A stop removes waiters.
 */
import PQueue from 'p-queue';
import { queueWork } from './queueWork';
import { control } from '../control';
import { busy, RETRY_AFTER_MAX_MS } from './requestRetry';
import { stopCut } from './stopCut';

/** how long new starts wait after a busy reply that named no wait */
const DEFAULT_PAUSE_MS = 2000;
/** runs with no busy reply before the limit rises by one */
const CLEAN_TO_RISE = 25;
/** the least time between a change of the limit and the next rise */
const RISE_EVERY_MS = 60_000;

/** The release is also available synchronously when the queue grants admission on the spot. */
type Admission = Promise<() => void> & { immediate?: () => void };

export interface ModelGate {
  /**
   * Wait for a call slot and return its idempotent release. A stop before admission rejects with its cut (#2009).
   */
  acquire(stop?: AbortSignal, priority?: number): Admission;
  beginRun(): (ran?: boolean) => void;
  onLimitChange(callback: (limit: number) => void): void;
  /** the service said it is busy; `retryAfterMs` is the wait it named, if any */
  throttled(retryAfterMs?: number): void;
  /** how many may run at once now */
  limit(): number;
}

class Gate implements ModelGate {
  private readonly now: () => number;
  private readonly queue: PQueue;
  private readonly listeners = new Set<(limit: number) => void>();
  private running = 0;
  private current = Infinity;
  private epoch = 0;
  /** runs begun before the latest cut and not yet back: replies from them are the same burst */
  private burstRuns = 0;
  private busyReplies = 0;
  private clean = 0;
  private changedAt = -Infinity;
  private pausedUntil = 0;
  private wake: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly max: () => number, now?: () => number) {
    this.now = now ?? (() => Date.now());
    this.queue = new PQueue({ concurrency: this.limit() });
  }

  limit(): number {
    return Math.max(1, Math.min(this.max(), this.current));
  }

  acquire(stop?: AbortSignal, priority = 0): Admission {
    this.syncLimit();
    const granted = Promise.withResolvers<() => void>();
    let immediate: (() => void) | undefined;
    const queued = queueWork(this.queue, async () => {
      const held = Promise.withResolvers<void>();
      const epoch = this.epoch;
      this.running++;
      let returned = false;
      immediate = () => {
        if (returned) return;
        returned = true;
        this.running--;
        if (epoch < this.epoch) this.burstRuns--;
        held.resolve();
      };
      granted.resolve(immediate);
      await held.promise;
    }, priority, stop);
    if (this.queue.isPaused && this.queue.size) this.resumeWhenReady();
    // Admission resolves as soon as the slot is held. The queued promise can reject first if a stop removes it.
    const admission = Promise.race([granted.promise, queued.then(
      () => granted.promise,
      (error: unknown) => { throw stop?.aborted ? stopCut(error, stop.reason) : error; },
    )]);
    return Object.assign(admission, { immediate });
  }

  onLimitChange(callback: (limit: number) => void): void {
    this.listeners.add(callback);
  }

  beginRun(): (ran?: boolean) => void {
    const busyAtStart = this.busyReplies;
    return (ran = true) => {
      if (!ran) return;
      this.clean = busyAtStart === this.busyReplies ? this.clean + 1 : 0;
      this.riseIfClean();
    };
  }

  private syncLimit(): void {
    const limit = this.limit();
    if (this.queue.concurrency === limit) return;
    this.queue.concurrency = limit;
    for (const callback of this.listeners) callback(limit);
  }

  throttled(retryAfterMs?: number): void {
    this.busyReplies++;
    this.clean = 0;
    // a reply while a pause is still running, or from a run begun before the last cut, is the same burst
    const sameBurst = this.burstRuns > 0 || this.now() < this.pausedUntil;
    const wait = Math.min(retryAfterMs ?? DEFAULT_PAUSE_MS, RETRY_AFTER_MAX_MS);
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + wait);
    if (wait > 0) {
      this.queue.pause();
      if (this.queue.size) this.resumeWhenReady();
    }
    if (sameBurst) return;
    this.current = Math.max(1, Math.floor(this.limit() / 2));
    this.changedAt = this.now();
    this.epoch++;
    this.burstRuns = this.running;
    this.syncLimit();
  }

  private resumeWhenReady(): void {
    if (this.now() >= this.pausedUntil) {
      if (this.wake) clearTimeout(this.wake);
      this.wake = undefined;
      this.queue.start();
    } else if (!this.wake) {
      this.wake = setTimeout(() => {
        this.wake = undefined;
        this.resumeWhenReady();
      }, this.pausedUntil - this.now());
    }
  }

  /** after enough clean runs, and a minute since the limit last changed, one more may run at once */
  private riseIfClean(): void {
    if (this.clean < CLEAN_TO_RISE || this.limit() >= this.max()) return;
    if (this.now() - this.changedAt < RISE_EVERY_MS) return;
    this.current = this.limit() + 1;
    this.changedAt = this.now();
    this.clean = 0;
    this.syncLimit();
  }
}

export const createGate = (o: { max: () => number; now?: () => number }): ModelGate => new Gate(o.max, o.now);

/** the one gate of this PC: the connectors report busy replies to it, and parallel model work waits on it */
export const modelGate: ModelGate = createGate({ max: () => control.limits.modelAtOnce });

/** A conflict can be retried by its caller without slowing other work. */
export function reportBusyResponse(status: number, retryAfter: () => number | undefined): void {
  if (status !== 409 && busy(status)) modelGate.throttled(retryAfter());
}
