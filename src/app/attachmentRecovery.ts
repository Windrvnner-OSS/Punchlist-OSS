import { control } from '../control';
import { settled } from './settled';
import { editLocal } from './localSettings';
import { DealId } from '../domain/model';
import { resultError, resultValue } from '../domain/result';
import { recoveredId } from '../domain/recovered';
import type { Store } from './store';
import { noted } from '../ports/errorNotes';

const CARRY_KEY = 'attachment-carries';

type Carry = { original: string; copy: string; since?: number };
const carryKey = ({ original, copy }: Carry) => `${original}:${copy}`;

function carryQueueLocation(store: Store): string {
  return store.services.local.pathOf?.(CARRY_KEY) ?? CARRY_KEY;
}

function savedCarries(store: Store): Map<string, Carry> {
  const local = store.services.local;
  const saved = local.read(CARRY_KEY);
  const slots = saved == null || Array.isArray(saved) ? saved : resultValue(editLocal(local, CARRY_KEY, queueSlots));
  return carriesFrom(slots, carryQueueLocation(store));
}

function carryOf(value: unknown): Carry | undefined {
  const entry = value as Partial<Carry> | null;
  const copy = DealId.safeParse(entry?.copy);
  const original = DealId.safeParse(entry?.original);
  const since = entry?.since;
  if (copy.success && original.success && copy.data !== original.data) {
    const time = typeof since === 'number' && Number.isFinite(since) ? { since } : {};
    return { copy: copy.data, original: original.data, ...time };
  }
}

function queueSlots(saved: unknown, retain?: (cause: Error) => void): unknown[] {
  if (saved == null) return [];
  if (Array.isArray(saved)) return saved;
  const error = new Error('The saved attachment carry queue is not a list');
  if (!retain) throw error;
  retain(error);
  return [];
}

function carriesFrom(saved: unknown, file: string): Map<string, Carry> {
  const carries = new Map<string, Carry>();
  for (const entry of queueSlots(saved)) {
    const carry = carryOf(entry);
    if (carry) carries.set(carryKey(carry), carry);
    else noted(new Error('An unreadable entry remains in the saved attachment carry queue'), file);
  }
  return carries;
}

/** #744: Change only decoded slots for this carry. Leave opaque slots and fields as saved. */
function editCarrySlots(slots: unknown[], key: string, carry?: Carry): unknown[] {
  let found = false;
  const next = slots.filter((entry) => {
    const decoded = carryOf(entry);
    if (!decoded || carryKey(decoded) !== key) return true;
    found = true;
    return carry !== undefined;
  });
  if (carry && !found) next.push(carry);
  return next;
}

/** What looking for the deal a recovered copy came from found: it, no such deal, or no answer (#744). */
export type RecoveredSource = { state: 'found'; id: string } | { state: 'none' } | { state: 'unknown' };

/** Find the source of an older recovered copy using the same IDs as repository recovery (#744). */
export async function recoveredAttachmentSource(store: Store, copy: string): Promise<RecoveredSource> {
  const repo = store.services.repo;
  const current = store.get().sync;
  const read = current ? undefined : repo.sync && await settled(() => repo.sync!());
  if (read && !read.ok) return { state: 'unknown' };
  const sync = current ?? (read?.ok ? read.value : undefined);
  if (!sync) return { state: 'none' };
  const deleted = await settled(() => repo.list('tombstone', '_'));
  if (!deleted.ok) return { state: 'unknown' };
  const installs = [sync.self.id, ...sync.peers.map(({ id }) => id)];
  const isSource = (id: string) => id.startsWith('d_') && installs.some((pc) => recoveredId(id, pc) === copy);
  const source = deleted.value.find(({ id }) => isSource(id));
  const id = source?.id;
  return id ? { state: 'found', id } : { state: 'none' };
}

/** Carry document references that were published on the original deal to its recovered copy (#744). */
export class AttachmentRecovery {
  private readonly pending = new Map<string, Carry>();
  private loaded = false;
  private readonly running = new Map<string, Promise<void>>();
  private readonly stopWatching: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private ready = false;
  private stopped = false;

  constructor(private readonly store: Store) {
    this.stopWatching = store.subscribe(() => this.updateReady());
    this.updateReady();
  }

  private updateReady() {
    const wasReady = this.ready;
    this.ready = this.store.get().boot.stage === 'ready' && !this.store.readOnly();
    if (this.ready && !wasReady) this.resume();
  }

  private save(key: string, carry?: Carry) {
    try {
      resultValue(editLocal(this.store.services.local, CARRY_KEY, (value, retain) =>
        editCarrySlots(queueSlots(value, retain), key, carry)));
      return true;
    } catch (error) {
      noted(error, `saving the carry queue in ${carryQueueLocation(this.store)}`);
      return false;
    }
  }

  /** A carry can still find files after the grace for holding sends has expired (#744). */
  waiting(copy: string) {
    const now = Date.now();
    // The carry still runs without a saved start time, but cannot claim an unproven grace period (#744).
    return [...this.pending.values()].some(({ copy: target, since }) =>
      target === copy && since !== undefined && now - since < control.timings.attachmentGrace);
  }

  queue(original: string, copy: string) {
    const key = carryKey({ original, copy });
    // a carry asked for again keeps the time it first waited from, so that asking does not restart the grace
    const carry = this.pending.get(key) ?? { original, copy, since: Date.now() };
    this.pending.set(key, carry);
    this.save(key, carry);
    return this.runCarry(key);
  }

  async run(copy: string) {
    const pending = [...this.pending].filter(([, carry]) => carry.copy === copy);
    await Promise.all(pending.map(([key]) => this.runCarry(key)));
  }

  private runCarry(key: string): Promise<void> | undefined {
    const active = this.running.get(key);
    if (active) return active;
    const carry = this.pending.get(key);
    // #744: A carry can depend on a predecessor that is still only in the saved queue.
    if (!carry || !this.loaded || !this.store.services.docs.carryAttached || !this.ready || this.stopped) return;
    const run = this.carry(key, carry);
    this.running.set(key, run);
    return run;
  }

  private async carry(key: string, carry: Carry) {
    const { original, copy } = carry;
    const docs = this.store.services.docs;
    // #744: yield before calling the port so the claim is in place even when the port throws immediately.
    await Promise.resolve();
    const hadPredecessor = this.mayReceiveMore(carry);
    let succeeded = false;
    try {
      const result = docs.carryAttached && await settled(() => docs.carryAttached!(original, copy));
      if (result && !result.ok) noted(resultError(result.error), 'carrying the attachments');
      // #744: Files left unresolved keep the carry queued.
      succeeded = !!result?.ok && result.value.unresolved === 0;
    } catch (error) {
      noted(error, 'carrying the attachments');
    }
    this.running.delete(key);
    if (this.stopped) return;
    if (this.pending.get(key) !== carry) return this.runCarry(key);
    if (succeeded && !hadPredecessor && !this.mayReceiveMore(carry)) {
      if (this.save(key)) this.pending.delete(key);
      else this.schedule();
    } else {
      this.save(key, carry);
      this.schedule();
    }
  }

  /** #744: A pending predecessor can still add files, even when it has no grace period left. */
  private mayReceiveMore({ original }: Carry) {
    return [...this.pending.values()].some(({ copy }) => copy === original);
  }

  private resume() {
    if (!this.ready || this.stopped) return;
    if (!this.loaded) this.loadSavedCarries();
    for (const key of this.pending.keys()) void this.runCarry(key);
  }

  /** #744: A failed startup read does not replace the saved queue or newer in-memory carries. */
  private loadSavedCarries() {
    try {
      for (const [key, carry] of savedCarries(this.store)) {
        // #744: A repeat request during a read failure can't restart or invent a saved carry's grace period.
        this.pending.set(key, carry);
      }
      this.loaded = true;
    } catch (error) {
      noted(error, `reading the carry queue in ${carryQueueLocation(this.store)}`);
      this.schedule();
    }
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.resume();
    }, control.timings.attachmentRetry);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop() {
    this.stopped = true;
    this.stopWatching();
    clearTimeout(this.timer);
  }
}
