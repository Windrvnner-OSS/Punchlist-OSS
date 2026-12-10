import { serves, type RoundKind } from '../domain/checkRounds';
import type { CheckState } from '../ports';
import { CheckDeliveryNotices } from './checkDelivery';
import type { Store } from './store';

type ManualKind = Exclude<RoundKind, 'first'>;
type Completed = { kind: ManualKind };

export class CheckPolling {
  readonly delivery = new CheckDeliveryNotices();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly running = new Map<string, ManualKind>();
  private readonly completed = new Map<string, Completed>();
  private readonly wanted = new Map<string, Set<ManualKind>>();

  poll(
    dealId: string, read: () => Promise<void>,
  ): Promise<void> {
    const pending = this.pending.get(dealId);
    if (pending) return pending;
    const request = Promise.resolve().then(read).finally(() => this.pending.delete(dealId));
    this.pending.set(dealId, request);
    return request;
  }

  completion(dealId: string): Completed | undefined {
    return this.completed.get(dealId);
  }

  started(dealId: string, kind: ManualKind): void {
    this.running.set(dealId, kind);
  }

  finished(store: Store, dealId: string, successful: boolean): void {
    const kind = this.running.get(dealId);
    this.running.delete(dealId);
    const wanted = this.wanted.get(dealId);
    if (successful && kind) {
      this.completed.set(dealId, { kind });
      if (wanted) for (const wait of wanted) {
        if (serves(kind, wait)) wanted.delete(wait);
      }
    }
    this.drain(store, dealId);
  }

  restart(
    store: Store, dealId: string, kind: NonNullable<NonNullable<CheckState['ended']>['restart']>,
    before: Completed | undefined,
  ): void {
    const completed = this.completed.get(dealId);
    if (completed && completed !== before && serves(completed.kind, kind)) return;
    const wanted = this.wanted.get(dealId) ?? new Set<ManualKind>();
    wanted.add(kind);
    this.wanted.set(dealId, wanted);
    this.drain(store, dealId);
  }

  private drain(store: Store, dealId: string): void {
    const wanted = this.wanted.get(dealId);
    if (!wanted?.size) {
      this.wanted.delete(dealId);
      return;
    }
    if (store.get().checks[dealId]?.busy || !store.services.ai.checkAll) return;
    if (store.quiescing || !store.get().deals[dealId]) {
      this.wanted.delete(dealId);
      return;
    }
    const kind = wanted.values().next().value!;
    wanted.delete(kind);
    // #2009: a round started from a finished check's poll outlives the request that polled; it ends with the host
    store.track(store.detached(() => store.checkEverything(dealId, kind === 'deep', kind === 'rest')));
  }
}
