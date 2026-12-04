import {
  applyViewPatch, type ViewChange, type ViewEffect, type ViewPatches, type ViewSnapshot,
} from '../app/hostChanges';
import type { ViewBuckets, ViewStatus } from '../app/hostView';
import type { PrivateViewBridge, PrivateViewEvent } from './bridge';
import {
  applyViewChange, createHostReplica, type HostReplica, replaceViewSnapshot,
  validViewChange, validViewEffects, validViewSnapshot,
} from './hostReplica';

interface ViewObserver {
  beforeInstall?(snapshot: ViewSnapshot): Promise<void>;
  changed(replica: HostReplica): void;
  effect(effect: ViewEffect): void;
  failed(error: unknown): void;
}

interface Delivery {
  epoch: string;
  from: number;
  to: number;
  snapshot?: ViewSnapshot;
  status: Partial<ViewStatus>;
  buckets: ViewPatches;
  events: ViewEffect[];
}

function mergeChanges(batch: Delivery, change: ViewChange) {
  for (const [key, incoming] of Object.entries(change.buckets)) {
    const name = key as keyof ViewBuckets;
    const buckets = batch.buckets as Record<string, { upserts: Record<string, unknown>; deletes: string[] }>;
    const current = buckets[name] ??= { upserts: Object.create(null), deletes: [] };
    const deleted = new Set(current.deletes);
    for (const id of incoming.deletes) {
      delete current.upserts[id];
      deleted.add(id);
    }
    for (const [id, value] of Object.entries(incoming.upserts)) {
      current.upserts[id] = value;
      deleted.delete(id);
    }
    current.deletes = [...deleted];
  }
  Object.assign(batch.status, change.status);
  for (const event of change.events) batch.events.push(event);
  batch.to = change.to;
}

function viewEvent(input: unknown): PrivateViewEvent | undefined {
  if (!input || typeof input !== 'object') return;
  const event = input as Record<string, unknown>;
  if (event.kind === 'invalidated' || event.kind === 'suspended' || event.kind === 'unavailable') {
    return { kind: event.kind };
  }
  if (event.kind === 'change' && validViewChange(event.change)) return { kind: 'change', change: event.change };
  if (event.kind === 'snapshot' && validViewSnapshot(event.snapshot)
    && validViewEffects(event.events)) {
    return { kind: 'snapshot', snapshot: event.snapshot, events: event.events };
  }
}

function bufferSnapshot(batch: Delivery | undefined, snapshot: ViewSnapshot, events: ViewEffect[]) {
  if (batch && (snapshot.epoch !== batch.epoch || snapshot.revision < batch.to)) return;
  const pending = batch?.events ?? [];
  for (const effect of events) pending.push(effect);
  return {
    epoch: snapshot.epoch, from: batch?.from ?? snapshot.revision, to: snapshot.revision,
    snapshot, status: {}, buckets: {}, events: pending,
  } satisfies Delivery;
}

function buffer(batch: Delivery | undefined, event: Extract<PrivateViewEvent, { kind: 'change' | 'snapshot' }>) {
  if (event.kind === 'snapshot') return bufferSnapshot(batch, event.snapshot, event.events);
  const { change } = event;
  if (batch && batch.epoch !== change.epoch) return;
  if (batch && change.to <= batch.to) return batch;
  if (batch && batch.to !== change.from) return;
  const next: Delivery = batch ?? {
    epoch: change.epoch, from: change.from, to: change.from,
    status: {}, buckets: {}, events: [],
  };
  mergeChanges(next, change);
  return next;
}

function install(snapshot: ViewSnapshot, pending?: Delivery): ViewSnapshot | undefined {
  if (!pending) return snapshot;
  if (pending.epoch !== snapshot.epoch) return;
  if (pending.snapshot) {
    if (pending.snapshot.revision < snapshot.revision) return;
  } else if (pending.from !== snapshot.revision) {
    return;
  }
  const base = pending.snapshot ?? snapshot;
  return { ...base, revision: pending.to, view: applyViewPatch(base.view, pending.buckets, pending.status) };
}

function snapshotReply(reply: unknown): ViewSnapshot {
  const payload = reply as { ok?: boolean; value?: unknown; error?: { message?: string } } | null;
  if (payload?.ok === true && validViewSnapshot(payload.value)) return payload.value;
  throw new Error(payload?.error?.message ?? 'The host gave an invalid view snapshot.');
}

interface Attempt {
  id: string;
  phase: 'attaching' | 'live' | 'suspended';
  stop: () => void;
  pending?: Delivery;
}

class ViewClient {
  private replica?: HostReplica;
  private current?: Attempt;
  private closed = false;
  private stopLoss = () => {};

  constructor(private bridge: PrivateViewBridge, private observer: ViewObserver) {
    this.stopLoss = bridge.onLoss((error) => this.failed(error, false));
    if (this.closed) this.stopLoss();
    else this.attach(true);
  }

  get = () => this.replica;
  close = () => this.stop(true);

  private retire(detach: boolean) {
    const attempt = this.current;
    this.current = undefined;
    if (!attempt) return;
    attempt.pending = undefined;
    attempt.stop();
    if (detach) {
      const request = { action: 'detachView', subscriptionId: attempt.id } as const;
      void Promise.resolve().then(() => this.bridge.request(request)).catch(() => undefined);
    }
  }

  private stop(detach: boolean) {
    if (this.closed) return;
    this.closed = true;
    this.retire(detach);
    this.stopLoss();
  }

  private failed(error: unknown, detach = true) {
    if (this.closed) return;
    this.stop(detach);
    this.observer.failed(error);
  }

  private notify(attempt: Attempt, events: ViewEffect[]) {
    if (this.current !== attempt || !this.replica) return;
    this.observer.changed(this.replica);
    for (const event of events) {
      if (this.current !== attempt) return;
      this.observer.effect(event);
    }
  }

  private invalidate(retry: boolean) {
    if (!retry) return this.failed(new Error('The fresh host view could not be installed.'));
    this.retire(true);
    this.attach(false);
  }

  private receive(attempt: Attempt, input: unknown, retry: boolean) {
    if (this.current !== attempt) return;
    const event = viewEvent(input);
    if (event?.kind === 'unavailable') return this.failed(new Error('No replacement folder view is available.'));
    if (event?.kind === 'invalidated') return this.invalidate(attempt.phase === 'suspended' || retry);
    if (attempt.phase === 'suspended') return;
    if (event?.kind === 'suspended') {
      // #1739: Retain the receiver for the replacement result, but fence the retired snapshot and effects.
      attempt.phase = 'suspended';
      attempt.pending = undefined;
      return;
    }
    if (!event) return this.invalidate(retry);
    if (attempt.phase === 'live') {
      this.deliver(attempt, event);
      return;
    }
    const pending = buffer(attempt.pending, event);
    if (!pending) return this.invalidate(retry);
    attempt.pending = pending;
  }

  private deliver(attempt: Attempt, event: Extract<PrivateViewEvent, { kind: 'change' | 'snapshot' }>) {
    const replica = this.replica;
    if (!replica) return;
    if (event.kind === 'snapshot') {
      if (event.snapshot.epoch !== replica.snapshot.epoch) return this.invalidate(true);
      if (event.snapshot.revision <= replica.snapshot.revision) return;
      replaceViewSnapshot(replica, event.snapshot);
      this.notify(attempt, event.events);
      return;
    }
    const result = applyViewChange(replica, event.change);
    if (result === 'resync') return this.invalidate(true);
    if (result === 'applied') this.notify(attempt, event.change.events);
  }

  private async begin(attempt: Attempt, retry: boolean) {
    try {
      const reply = await this.bridge.request({ action: 'attachView', subscriptionId: attempt.id });
      if (this.current !== attempt || attempt.phase !== 'attaching') return;
      const snapshot = snapshotReply(reply);
      if (this.observer.beforeInstall) await this.observer.beforeInstall(snapshot);
      if (this.current !== attempt || attempt.phase !== 'attaching') return;
      const pending = attempt.pending;
      const next = install(snapshot, pending);
      if (!next) return this.invalidate(retry);
      const previous = this.replica?.snapshot;
      if (previous?.epoch === next.epoch && previous.revision > next.revision) return this.invalidate(retry);
      if (this.replica) replaceViewSnapshot(this.replica, next);
      else this.replica = createHostReplica(next);
      attempt.pending = undefined;
      attempt.phase = 'live';
      this.notify(attempt, pending?.events ?? []);
    } catch (error) {
      if (this.current === attempt && attempt.phase !== 'suspended') this.failed(error);
    }
  }

  private attach(retry: boolean) {
    if (this.closed) return;
    const attempt: Attempt = { id: crypto.randomUUID(), phase: 'attaching', stop: () => {} };
    this.current = attempt;
    const stop = this.bridge.receive(attempt.id, (event) =>
      this.receive(attempt, event, attempt.phase === 'live' || retry));
    if (this.current !== attempt) {
      stop();
      return;
    }
    attempt.stop = stop;
    void this.begin(attempt, retry);
  }
}

export function connectHostView(bridge: PrivateViewBridge, observer: ViewObserver) {
  const { get, close } = new ViewClient(bridge, observer);
  return { get, close };
}
