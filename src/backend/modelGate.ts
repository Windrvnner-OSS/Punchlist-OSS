/**
 * The gate on parallel model work: how many agent runs (and memo write-ups) go at once on this PC.
 *
 * Decision: parallel model work defaults to `limits.modelAtOnce` (4) at a time. A busy reply from the service halves
 * the limit, once for a burst of replies, and holds new starts back for the retry wait. After `CLEAN_TO_RISE` runs with
 * no busy reply the limit rises by one, no more than once a minute. A caller takes a permit with `acquire`, does its
 * own work in its own context, and gives the permit back in `finally`; the gate never starts a caller's work itself.
 */
import { control } from '../control';
import { busy, RETRY_AFTER_MAX_MS } from './requestRetry';
import { stopCut } from './stopCut';

/** how long new starts wait after a busy reply that named no wait */
const DEFAULT_PAUSE_MS = 2000;
/** runs with no busy reply before the limit rises by one */
const CLEAN_TO_RISE = 25;
/** the least time between a change of the limit and the next rise */
const RISE_EVERY_MS = 60_000;

export interface ModelGate {
  /**
   * waits for a slot; the answer gives it back (once, however often it is called). `ran` false says the slot was
   * given back without asking anything, which is not a clean run. A waiter whose `stop` fires first leaves the queue
   * and rejects with the stop's cut, taking no slot (#2009).
   */
  acquire(stop?: AbortSignal): Promise<(ran?: boolean) => void>;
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

class Gate implements ModelGate {
  private readonly now: () => number;
  private readonly waiting: (() => void)[] = [];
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
  }

  limit(): number {
    return Math.max(1, Math.min(this.max(), this.current));
  }

  acquire(stop?: AbortSignal): Promise<(ran?: boolean) => void> {
    if (stop?.aborted) return Promise.reject(stopCut(undefined, stop.reason));
    return new Promise((resolve, reject) => {
      const grant = () => {
        stop?.removeEventListener('abort', leave);
        const permit: Permit = { epoch: this.epoch, busyAtStart: this.busyReplies, returned: false };
        resolve((ran = true) => this.permitBack(permit, ran));
      };
      // #2009: a stopped waiter leaves the queue before it is granted, so it holds no slot and the others keep theirs
      const leave = () => {
        this.waiting.splice(this.waiting.indexOf(grant), 1);
        reject(stopCut(undefined, stop?.reason));
      };
      stop?.addEventListener('abort', leave, { once: true });
      this.waiting.push(grant);
      this.start();
    });
  }

  throttled(retryAfterMs?: number): void {
    this.busyReplies++;
    this.clean = 0;
    // a reply while a pause is still running, or from a run begun before the last cut, is the same burst
    const sameBurst = this.burstRuns > 0 || this.now() < this.pausedUntil;
    const wait = Math.min(retryAfterMs ?? DEFAULT_PAUSE_MS, RETRY_AFTER_MAX_MS);
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + wait);
    if (sameBurst) return;
    this.current = Math.max(1, Math.floor(this.limit() / 2));
    this.changedAt = this.now();
    this.epoch++;
    this.burstRuns = this.running;
  }

  /** start waiting runs while there are slots and no pause */
  private start(): void {
    while (this.waiting.length && this.running < this.limit()) {
      if (this.now() < this.pausedUntil) {
        this.wakeAfterPause();
        return;
      }
      this.running++;
      this.waiting.shift()!();
    }
  }

  private wakeAfterPause(): void {
    if (this.wake) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;
      this.start();
    }, Math.max(0, this.pausedUntil - this.now()));
  }

  private permitBack(permit: Permit, ran: boolean): void {
    if (permit.returned) return;
    permit.returned = true;
    this.running--;
    if (permit.epoch < this.epoch) this.burstRuns--;
    if (ran) this.clean = permit.busyAtStart === this.busyReplies ? this.clean + 1 : 0;
    this.riseIfClean();
    this.start();
  }

  /** after enough clean runs, and a minute since the limit last changed, one more may run at once */
  private riseIfClean(): void {
    if (this.clean < CLEAN_TO_RISE || this.limit() >= this.max()) return;
    if (this.now() - this.changedAt < RISE_EVERY_MS) return;
    this.current = this.limit() + 1;
    this.changedAt = this.now();
    this.clean = 0;
  }
}

export const createGate = (o: { max: () => number; now?: () => number }): ModelGate => new Gate(o.max, o.now);

/** the one gate of this PC: the connectors report busy replies to it, and parallel model work waits on it */
export const modelGate: ModelGate = createGate({ max: () => control.limits.modelAtOnce });

/** A conflict can be retried by its caller without slowing other work. */
export function reportBusyResponse(status: number, retryAfter: () => number | undefined): void {
  if (status !== 409 && busy(status)) modelGate.throttled(retryAfter());
}
