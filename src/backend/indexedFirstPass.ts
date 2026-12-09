import type { nodeAi } from './ai';
import type { Folder } from './folder';
import { currentStopSignal, withoutStopSignal } from './signInToken';
import { stoppedFailure, untilStopped } from './stopped';
import type { Result } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { whenSettled } from '../domain/errors';

type FirstPassAi = Pick<ReturnType<typeof nodeAi>, 'checkAll' | 'firstPass' | 'settled'>;
type OwedPass = { checking: boolean; timer: ReturnType<typeof setTimeout>; ready?: Promise<unknown> };

/**
 * A look before a check of everything may find new documents. That check reads them first, then the first pass
 * fills in anything it did not cover. If the check never starts, the first pass runs anyway. Queued work stays on
 * this PC so the next host can recover it if this one stops early.
 */
export class IndexedFirstPass {
  private readonly running = new Set<Promise<unknown>>();
  private readonly owed = new Map<string, OwedPass>();

  constructor(
    private readonly local: Pick<Folder, 'read' | 'write'>,
    private readonly ai: () => FirstPassAi,
    private readonly beforePass: (dealId: string) => Promise<unknown> | undefined,
    private readonly runningLookup: (dealId: string) => Promise<unknown> | undefined = () => undefined,
  ) {}

  /** What a deal's check or first pass waits for first: its key-information lookup, when one is due (#1739). */
  private lookupEnded(dealId: string) {
    const lookup = this.beforePass(dealId);
    return lookup && whenSettled(lookup);
  }

  indexed(dealId: string, how?: { forCheck?: boolean }) {
    const ready = this.lookupEnded(dealId);
    if (how?.forCheck) this.owe(dealId, ready);
    else this.firstPass(dealId, ready);
  }

  /** Install the check handoff and resume first passes owed by the previous host. */
  start() {
    const ai = this.ai();
    const checkAll = ai.checkAll;
    ai.checkAll = async (input) => {
      const work = this.owed.get(input.dealId);
      if (work) work.checking = true;
      try {
        // a check of everything reads the parties once, so it too waits for the lookup that fills them (#1739)
        // with no owed pass it waits only for a lookup already running, never for a folder look past its own deadline
        const stopped = await this.lookupOrStop(work ? work.ready : this.runningLookup(input.dealId));
        return stopped ?? (await checkAll(input));
      } finally {
        if (this.owed.has(input.dealId)) this.pay(input.dealId);
      }
    };
    this.resumeOwed();
  }

  /**
   * #2009: the check's caller waits for the lookup until its own stop, which ends only this wait: the lookup is the
   * deal's and goes on, and a first pass the check owed still runs after it. Returns the stopped failure, if stopped.
   */
  private lookupOrStop(lookup: Promise<unknown> | undefined): Promise<Result<never> | undefined> {
    const ended = Promise.resolve(lookup).then(() => undefined, (error) => {
      noted(error, 'the lookup a check waited on');
      return undefined;
    });
    return untilStopped<Result<never> | undefined>(ended, currentStopSignal(), (reason) => stoppedFailure(reason));
  }

  async idle() {
    while (this.running.size) await Promise.allSettled([...this.running]);
    await this.ai().settled();
  }

  close() {
    for (const work of this.owed.values()) clearTimeout(work.timer);
  }

  private firstPass(dealId: string, ready?: Promise<unknown>) {
    const run = () => this.ai().firstPass(dealId);
    // #2009: a pass runs after the check that owed it, and never takes that check's stop
    const promise = withoutStopSignal(() => (ready ? ready.then(run) : run()));
    this.running.add(promise);
    void promise.finally(() => this.running.delete(promise)).catch((error) => noted(error, 'the indexed first pass'));
  }

  private keepOwed() {
    try {
      this.local.write('owed.json', JSON.stringify([...this.owed.keys()]));
    } catch (error) { noted(error, 'saving the owed checks'); /* the first pass then waits for the next check */ }
  }

  private pay(dealId: string) {
    const work = this.owed.get(dealId);
    if (work) clearTimeout(work.timer);
    this.owed.delete(dealId);
    this.keepOwed();
    this.firstPass(dealId, work?.ready);
  }

  private owe(dealId: string, ready?: Promise<unknown>) {
    if (this.owed.has(dealId)) return;
    const timer = setTimeout(() => {
      if (this.owed.get(dealId)?.checking === false) this.pay(dealId);
    }, 2 * 60_000);
    timer.unref?.();
    this.owed.set(dealId, { checking: false, timer, ready });
    this.keepOwed();
  }

  private resumeOwed() {
    let left: unknown;
    try {
      left = JSON.parse(this.local.read('owed.json') ?? '[]');
    } catch (error) { noted(error, 'reading the owed checks'); /* none */ }
    if (!Array.isArray(left) || !left.length) return;
    try {
      this.local.write('owed.json', '[]');
    } catch (error) { noted(error, 'clearing the owed checks'); /* run again next time */ }
    // The host installs its lookup handoff right after composing the backend: a recovered pass asks for it a tick
    // later, so it too waits for the lookup that fills the parties (#1739).
    queueMicrotask(() => {
      for (const id of left) if (typeof id === 'string') this.firstPass(id, this.lookupEnded(id));
    });
  }
}
