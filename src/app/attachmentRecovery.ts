import { settled } from './settled';
import { editLocal } from './localSettings';
import { DealId } from '../domain/model';
import { recoveredId } from '../domain/recovered';
import type { Store } from './store';
import { noted } from '../ports/errorNotes';

const CARRY_KEY = 'attachment-carries';
const RETRY_MS = 30_000;
/**
 * How long a carry that finds nothing yet holds sends back as "still attaching" (#744). A source whose lines have not
 * synced here is told apart from one that never had any only by waiting; after this the files are reported missing
 * as usual, and the carry keeps retrying so that lines arriving later are still carried.
 */
const GRACE_MS = 10 * 60_000;

type Carry = { original: string; copy: string; since: number };
const carryKey = ({ original, copy }: Carry) => `${original}:${copy}`;

function savedCarries(store: Store): Map<string, Carry> {
  return carriesFrom(store.services.local.read(CARRY_KEY));
}

function carriesFrom(saved: unknown): Map<string, Carry> {
  const carries = new Map<string, Carry>();
  if (!Array.isArray(saved)) return carries;
  for (const entry of saved as Partial<Carry>[]) {
    const copy = DealId.safeParse(entry?.copy);
    const original = DealId.safeParse(entry?.original);
    if (copy.success && original.success && copy.data !== original.data) {
      const since = typeof entry.since === 'number' && Number.isFinite(entry.since) ? entry.since : Date.now();
      const carry = { copy: copy.data, original: original.data, since };
      carries.set(carryKey(carry), carry);
    }
  }
  return carries;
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
      editLocal(this.store.services.local, CARRY_KEY, (value) => {
        const saved = carriesFrom(value);
        if (carry) saved.set(key, carry);
        else saved.delete(key);
        return [...saved.values()];
      });
    } catch (error) {
      noted(error, 'saving the carry queue');
      // Unavailable storage leaves the carry queued in memory.
    }
  }

  waiting(copy: string) {
    const now = Date.now();
    return [...this.pending.values()].some((carry) => carry.copy === copy && now - carry.since < GRACE_MS);
  }

  queue(original: string, copy: string) {
    const key = carryKey({ original, copy, since: 0 });
    // a carry asked for again keeps the time it first waited from, so that asking does not restart the grace
    const carry = { original, copy, since: this.pending.get(key)?.since ?? Date.now() };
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
    let succeeded = false;
    try {
      const result = docs.carryAttached && await settled(() => docs.carryAttached!(original, copy));
      succeeded = !!result?.ok && result.value.unresolved === 0;    // #744: files left unresolved keep the carry queued
    } catch (error) { noted(error, 'carrying the attachments'); /* a refused or failed carry stays pending */ }
    this.running.delete(key);
    if (this.stopped) return;
    if (this.pending.get(key) !== carry) return this.runCarry(key);
    if (succeeded && !this.mayReceiveMore(carry)) {
      this.pending.delete(key);
      this.save(key);
    } else {
      this.save(key, carry);
      this.schedule();
    }
  }

  /** An earlier recovery can still add files to the source of a later one. */
  private mayReceiveMore({ original }: Carry) {
    return this.waiting(original);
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
        if (!this.pending.has(key)) this.pending.set(key, carry);
      }
      this.loaded = true;
    } catch (error) {
      noted(error, 'reading the carry queue');
      this.schedule();
    }
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.resume();
    }, RETRY_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop() {
    this.stopped = true;
    this.stopWatching();
    clearTimeout(this.timer);
  }
}
