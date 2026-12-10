import { control } from '../control';
import type { Operation } from '../domain/model';
import { errorChainText, failureText, fail, type Failure, type Result } from '../domain/result';
import type { Command } from './command';
import { settled } from './settled';
import type { Store } from './store';

/** the key a kept reply's tries share, so the one that goes through settles every earlier one still waiting */
export const replyKey = (input: unknown) => `reply:${(input as { requestOpId?: unknown } | null)?.requestOpId}`;
/** A temporary refusal leaves the reply waiting. Other refusals are the record's to settle. */
export const NOT_YET = new Set<Failure['kind']>(['conflict', 'unreachable', 'failed', 'storageFull']);
/** a kept reply waiting to be written: its tries so far, when it is next due, and the gap after that */
export type WaitingReply = {
  cmd: Command<any>;
  input: unknown;
  last?: Failure['kind'];
  /** the words of the latest refusal, shown on the draft if the tries run out */
  why?: string;
  tries: number;
  due: number;
  gap: number;
};

type ReplyHooks = {
  waiting: Map<string, WaitingReply>;
  stopped: ReadonlyMap<string, Pick<WaitingReply, 'last'>>;
  retryStopped: (id: string) => void;
  attempt: (reply: WaitingReply) => Promise<Result<unknown>>;
  hold: (id: string, reply: WaitingReply, error: Failure) => Promise<void>;
  end: (id: string) => void;
  stop: (id: string) => void;
  keep: (cmd: Command<any>, input: unknown) => Promise<boolean>;
  delay: (gap: number, resolve: () => void) => void;
};

/** A folder refusal counts only the replies due in this round. */
function countsInRound(reply: WaitingReply, dueBy: number, open: boolean, blocked: boolean): boolean {
  return (open && !blocked) || reply.due <= dueBy;
}

type ForcedReplyRound = 'reconnect' | 'retryNow';

export class ReplyRound {
  private timer: (() => void) | null = null;
  private busy = false;
  private soon = false;
  private afterRound?: ForcedReplyRound;

  constructor(private readonly store: Store, private readonly hooks: ReplyHooks) {}

  deferWhenIdle() {
    if (!this.busy) this.deferWaitingReplies();
  }

  private cancelReplyTimer() {
    this.timer?.();
    this.timer = null;
  }

  /** the round's timer is set for the reply due first (a round under way sets it when it ends) */
  schedule() {
    if (this.store.quiescing) {
      this.deferWhenIdle();
      return;
    }
    if (this.busy) return;
    this.cancelReplyTimer();
    let due = Infinity;
    for (const reply of this.hooks.waiting.values()) {
      if (reply.due < due) due = reply.due;
    }
    if (due === Infinity) return;
    this.timer = this.store.after(Math.max(0, due - this.store.now()), () => {
      this.timer = null;
      return this.run();
    }, true);
  }
  retryNow(): Promise<void> {
    return this.run(true, 'retryNow');
  }

  folderAvailable(reconnected: boolean) {
    if (reconnected) {
      this.store.track(this.run(true, 'reconnect'));
      return;
    }
    this.requeueStoppedReplies('reconnect');
    if (this.hooks.waiting.size) this.store.track(this.run(true));
  }

  // #22: Held replies still need a version choice. A probe only requeues replies stopped by the outage.
  private requeueStoppedReplies(reason: ForcedReplyRound) {
    for (const [requestId, reply] of this.hooks.stopped) {
      const shouldRetry = reason === 'retryNow' ? reply.last !== 'rejected' : reply.last === 'unreachable';
      if (shouldRetry) this.hooks.retryStopped(requestId);
    }
  }

  /**
   * Try due replies in order, or try them all after reconnecting or Retry Now. A folder refusal sends that reply
   * to the back and counts a try for the other due replies without writing them. A successful write opens the round
   * to every waiting reply.
   */
  async run(all = false, forced?: ForcedReplyRound): Promise<void> {
    if (this.store.quiescing) return;
    if (this.busy) {
      this.queueNextRound(all, forced);
      return;
    }
    this.busy = true;
    this.soon = false;
    this.afterRound = undefined;
    this.cancelReplyTimer();
    let blocked = false;
    try {
      if (forced) this.requeueStoppedReplies(forced);
      const outcome = await this.runReplyRound(all);
      blocked = outcome.blocked;
      if (!this.store.quiescing) this.scheduleCountedReplies(outcome.counted);
    } finally {
      this.busy = false;
      // #1739: In-flight attempts finish before these replies can be left for the next host.
      if (this.store.quiescing) this.deferWaitingReplies();
    }
    if (this.store.quiescing) return;
    // #22: Requeue after accounting, including replies that just exhausted their tries.
    if (this.afterRound) return this.run(true, this.afterRound);
    if (!this.hooks.waiting.size) return;
    // #22: A probe overlapping a refused write does not bypass that round’s backoff.
    if (this.soon && !blocked) return this.run(true);
    this.schedule();
  }

  // #22: Retry Now already requeues every stopped reply that a reconnect would requeue.
  private queueNextRound(all: boolean, forced?: ForcedReplyRound) {
    if (forced) {
      if (this.afterRound !== 'retryNow') this.afterRound = forced;
    } else if (all) {
      this.soon = true;
    }
  }

  private async runReplyRound(all: boolean) {
    // Replies due within a moment share this round.
    const dueBy = this.store.now() + this.store.replyWait.first / 5;
    const counted: string[] = [];
    let open = all;
    let blocked = false;
    for (const [requestId, reply] of [...this.hooks.waiting]) {
      if (this.store.quiescing) break;
      if (!this.hooks.waiting.has(requestId)) continue;
      if (!countsInRound(reply, dueBy, open, blocked)) continue;
      counted.push(requestId);
      if (blocked) continue;
      const outcome = await this.retryWaitingReply(requestId, reply);
      if (outcome === 'written') open = true;
      if (outcome === 'blocked') blocked = true;
    }
    return { counted, blocked };
  }

  private async retryWaitingReply(requestId: string, reply: WaitingReply) {
    const result = await this.hooks.attempt(reply)
      .catch((error) => fail({ kind: 'failed' as const, message: 'threw', cause: errorChainText(error) }));
    if (result.ok) {
      this.hooks.end(requestId);
      return 'written';
    }
    if (result.error.kind === 'rejected') {
      await this.hooks.hold(requestId, reply, result.error);
      return;
    }
    if (!NOT_YET.has(result.error.kind)) {
      this.hooks.end(requestId);
      return;
    }
    reply.last = result.error.kind;
    reply.why = failureText(result.error);
    if (result.error.kind === 'conflict') return;
    // Start the next round with a different reply when the folder refused this one.
    this.hooks.waiting.delete(requestId);
    this.hooks.waiting.set(requestId, reply);
    return 'blocked';
  }

  private scheduleCountedReplies(counted: string[]) {
    const at = this.store.now();
    for (const requestId of counted) {
      const reply = this.hooks.waiting.get(requestId);
      if (!reply) continue;
      if (++reply.tries >= control.limits.replyTries) {
        this.hooks.stop(requestId);
        continue;
      }
      reply.due = at + reply.gap;
      reply.gap = Math.min(reply.gap * 2, this.store.replyWait.max);
    }
  }

  private readonly retiringReplies = new Set<string>();

  private deferWaitingReplies() {
    for (const [requestId, reply] of this.hooks.waiting) {
      if (this.retiringReplies.has(requestId)) continue;
      this.retiringReplies.add(requestId);
      this.store.track(this.deferWaitingReply(requestId, reply));
    }
  }

  // #1739: A refusal of the first append can leave the returned text only in memory.
  private async deferWaitingReply(requestId: string, reply: WaitingReply) {
    try {
      let gap = this.store.replyWait.first;
      while (!(await this.hooks.keep(reply.cmd, reply.input))) {
        // This wait belongs to the admitted journal write, whose Store timers have already been canceled.
        await new Promise<void>((resolve) => { this.hooks.delay(gap, resolve); });
        gap = Math.min(gap * 2, this.store.replyWait.max);
      }
      this.hooks.end(requestId);
    } finally {
      this.retiringReplies.delete(requestId);
    }
  }
}

export async function keepReplyInJournal(
  store: Store, windowId: string, unwritten: Map<string, string | undefined>,
  cmd: Command<any>, input: unknown, publish: (op: Operation) => void,
): Promise<boolean> {
  const key = replyKey(input);
  if ([...unwritten.values()].includes(key)) return true;
  const opId = store.services.ids.next('op');
  const op: Operation = {
    id: opId, command: cmd.name, input, targets: cmd.targets(store.get(), input as any), baseRevs: {},
    dealId: (input as { dealId?: string }).dealId, state: 'pending', window: windowId,
    startedAt: store.services.clock.now(),
  };
  const saved = await settled(() => store.services.repo.transaction({
    writes: [{ kind: 'op', id: opId, data: op, expectedRev: null }],
  }));
  if (!saved.ok) return false;
  publish(op);
  unwritten.set(opId, key);
  return true;
}
