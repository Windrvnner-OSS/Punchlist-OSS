import { randomUUID } from 'node:crypto';
import { chained, isKind } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { RECOVERY_SCHEMA, parseRecoveryState, type RecoveryState as State } from './pendingSaveState';
import { PendingEffectAttempts } from './pendingEffectAttempts';
import type { nodeFolder } from './nodeFolder';
import { parsePublishedName, publishedName, readSealedSave, type SealedSave } from './sealedSave';

export type PendingSave = Omit<State, 'schema'> & { sealed: SealedSave };
type PrivateFolder = Pick<ReturnType<typeof nodeFolder>,
  'read' | 'list' | 'publishExclusiveBytes' | 'readPublishedBytes' | 'writeDurable' | 'removeDurable' |
  'publishedHint' | 'readPublishedInput' | 'sweepWorkingFiles'>;

function retiredSave(state: Omit<State, 'schema'>, duplicate?: SealedSave): SealedSave | null {
  if (!duplicate) return null;
  if (duplicate.sealedDigest !== state.retiredDigest) throw new Error('Recovery already exists with different input');
  return duplicate;
}

function assertIdentity(id: string, state: Omit<State, 'schema'>, sealed: SealedSave): void {
  const target = parsePublishedName(state.target);
  const proof = state.proof && parsePublishedName(state.proof);
  if (sealed.saveId !== id || !target || publishedName(sealed, target.physicalId) !== state.target) {
    throw new Error('Recovery identity differs');
  }
  for (const name of state.unflushedTargets ?? []) {
    const unflushed = parsePublishedName(name);
    if (!unflushed || publishedName(sealed, unflushed.physicalId) !== name) {
      throw new Error('Unflushed target identity differs');
    }
  }
  if (state.proof && (!proof || proof.digest !== sealed.sealedDigest || proof.kind !== sealed.kind)) {
    throw new Error('Recovery proof identity differs');
  }
}

/** Like the operation journal, private recovery stores exact input and replaces its state atomically. */
export class PendingSaves {
  private readonly freshInputs = new WeakMap<PendingSave, { name: string; stamp: string }>();
  private activeInput?: { name: string; stamp: string };
  private readonly committed = new Map<string, { hint: string; entry: PendingSave | null }>();

  readonly ready: Promise<void>;

  readonly effects: PendingEffectAttempts;

  private readonly pattern: RegExp;
  private readonly prefix: string;

  constructor(private readonly folder: PrivateFolder, private readonly binding: string, namespace?: string) {
    this.prefix = namespace === undefined ? 'pending-save' : `pending-save-${sha256(namespace)}`;
    this.pattern = new RegExp(`^(committed-)?${this.prefix}\\.([A-Za-z0-9_-]+)\\.json$`);
    this.effects = new PendingEffectAttempts(folder);
    this.ready = folder.sweepWorkingFiles().catch((error) => noted(error, 'Sweeping private recovery temps'));
  }

  private draftName(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid save ID');
    return `${this.prefix}.${id}.json`;
  }

  // Commit evidence cannot be overwritten by a stale attempt writing the draft path.
  private receiptName(id: string): string {
    return `committed-${this.draftName(id)}`;
  }

  private decode(id: string, text: string, duplicate?: SealedSave): PendingSave | null {
    try {
      const { schema: _schema, ...state } = parseRecoveryState(this.stem(id), text);
      this.assertBinding(id, state);
      const sealed = state.retiredDigest ? retiredSave(state, duplicate) : this.readInput(state.input, duplicate);
      if (!sealed) return null;
      assertIdentity(id, state, sealed);
      return { ...state, sealed };
    } catch (error) {
      throw chained(`Reading recovery save ${id}`, error);
    }
  }

  private stem(id: string): string {
    return this.draftName(id).slice(0, -'.json'.length);
  }

  private readInput(input: string | undefined, duplicate?: SealedSave): SealedSave {
    if (!input) throw new Error('Recovery input reference is missing');
    const stamp = this.activeInput?.name === input ? this.activeInput.stamp : undefined;
    const bytes = stamp ? this.folder.readPublishedInput(input, stamp) : this.folder.readPublishedBytes(input);
    if (!bytes) throw new Error('Recovery bytes are missing');
    return duplicate?.bytes.equals(bytes) ? duplicate : readSealedSave(bytes);
  }

  private assertBinding(id: string, state: Omit<State, 'schema'>): void {
    if (state.binding !== this.binding) throw new Error(`Save ${id} belongs to a different folder or account`);
  }

  get(id: string): PendingSave | null {
    const text = this.readState(id);
    if (text === null) return null;
    return this.decode(id, text);
  }

  private readState(id: string): string | null {
    return this.folder.read(this.receiptName(id)) ?? this.folder.read(this.draftName(id));
  }

  list(onError: (name: string, error: unknown) => void = (_name, error) => { throw error; }): PendingSave[] {
    const names = new Set(this.folder.list());
    return [...names].flatMap((name) => {
      const match = this.pattern.exec(name);
      if (!match || (!match[1] && names.has(this.receiptName(match[2])))) return [];
      try {
        const entry = this.readListed(name, match[2], Boolean(match[1]));
        return entry ? [entry] : [];
      } catch (error) {
        onError(name, chained(`Opening recovery file ${name}`, error));
        return [];
      }
    });
  }

  private readListed(name: string, id: string, receipt: boolean): PendingSave | null {
    const hint = receipt ? this.folder.publishedHint(name) : null;
    const cached = this.committed.get(name);
    if (hint && cached?.hint === hint) return cached.entry;
    this.committed.delete(name);
    const text = this.folder.read(name);
    if (text === null) return null;
    const entry = this.decode(id, text);
    if (hint && (!entry || entry.status === 'committed')) this.committed.set(name, { hint, entry });
    return entry;
  }

  freeze(sealed: SealedSave): PendingSave {
    return this.freezeState(sealed, 'draft').save;
  }

  /** A new save can reserve its first attempt in the same exclusive write that keeps its input. */
  freezeForAttempt(sealed: SealedSave): { save: PendingSave; applied: boolean } {
    const frozen = this.freezeState(sealed, 'pending');
    if (!frozen.applied) return frozen;
    const receipt = this.folder.read(this.receiptName(sealed.saveId));
    return receipt === null ? frozen : { save: this.requireSameSave(sealed, receipt), applied: false };
  }

  private freezeState(sealed: SealedSave, status: 'draft' | 'pending'): { save: PendingSave; applied: boolean } {
    const id = sealed.saveId;
    const existing = this.readReservation(id);
    if (existing !== undefined) return { save: this.requireSameSave(sealed, existing), applied: false };
    const input = `${this.stem(id)}.${process.pid}-${randomUUID()}.sealed`;
    const next: PendingSave = { sealed, binding: this.binding, target: publishedName(sealed), status, input };
    try {
      this.folder.publishExclusiveBytes(input, sealed.bytes);
    } catch (error) {
      throw chained(`Keeping recovery bytes for ${id}`, error);
    }
    this.rememberFreshInput(next, input);
    try {
      this.folder.publishExclusiveBytes(this.draftName(id), Buffer.from(this.encode(next)));
      return { save: next, applied: true };
    } catch (error) {
      // An ambiguous write may have published the reference. Leave it for recovery or the dead-writer sweep.
      if (!isKind(error, 'EEXIST')) throw chained(`Keeping recovery bytes for ${id}`, error);
      return { save: this.readFreezeWinner(sealed, input, error), applied: false };
    }
  }

  private rememberFreshInput(save: PendingSave, input: string): void {
    // This unique private path was just placed and flushed by this attempt.
    try {
      const stamp = this.folder.publishedHint(input);
      if (stamp) this.freshInputs.set(save, { name: input, stamp });
    } catch (error) {
      noted(error, `Checking the identity of durable recovery input ${input}`);
    }
  }

  /** Only the synchronous attempt that froze the input can reuse its completed durability boundary. */
  withFreshInput<T>(save: PendingSave, action: () => T): T {
    const previous = this.activeInput;
    this.activeInput = this.freshInputs.get(save);
    this.freshInputs.delete(save);
    try {
      return action();
    } finally {
      this.activeInput = previous;
    }
  }

  private readReservation(id: string): string | undefined {
    return this.folder.read(this.receiptName(id)) ??
      this.folder.readPublishedBytes(this.draftName(id))?.toString('utf8');
  }

  private readFreezeWinner(sealed: SealedSave, input: string, collision: unknown): PendingSave {
    const id = sealed.saveId;
    try {
      const text = this.readReservation(id);
      if (text === undefined) throw new Error('Recovery file is not readable');
      const winner = parseRecoveryState(this.stem(id), text);
      if (winner.input !== input) this.folder.removeDurable(input);
      return this.requireSameSave(sealed, text);
    } catch (error) {
      throw chained(`Recovery already exists for ${id}`, new AggregateError([collision, error]));
    }
  }

  private requireSameSave(sealed: SealedSave, text: string): PendingSave {
    const current = this.decode(sealed.saveId, text, sealed);
    if (!current || !current.sealed.bytes.equals(sealed.bytes)) {
      throw new Error(`Recovery already exists with different input for ${sealed.saveId}`);
    }
    return current;
  }

  markAttempt(id: string, observed?: PendingSave): { save: PendingSave; applied: boolean } {
    const saved = observed ?? this.get(id);
    if (!saved) throw new Error(`Missing recovery save ${id}`);
    return this.transition(saved, 'pending', undefined, saved.target);
  }

  update(saved: PendingSave, status: State['status'], error?: unknown, target = saved.target): PendingSave {
    return this.transition(saved, status, error, target).save;
  }

  private transition(
    saved: PendingSave, status: State['status'], error: unknown, target: string,
  ): { save: PendingSave; applied: boolean } {
    const id = saved.sealed.saveId;
    const name = status === 'committed' ? this.receiptName(id) : this.draftName(id);
    try {
      const text = this.readState(id);
      const current = text === null ? null : this.decode(id, text, saved.sealed);
      if (!current || !current.sealed.bytes.equals(saved.sealed.bytes)) {
        throw new Error(`Recovery input changed for ${id}`);
      }
      if (current.status === 'committed') return { save: current, applied: false };
      const changed = current.status !== saved.status || current.target !== saved.target;
      if (status !== 'committed' && changed) return { save: current, applied: false };
      const cause = status === 'committed' ? undefined : error === undefined
        ? current.cause : errorText(error);
      const next = {
        ...current, shortLength: saved.shortLength, unflushedTargets: saved.unflushedTargets,
        proof: saved.proof, status, target, cause,
      };
      this.folder.writeDurable(name, this.encode(next));
      const receipt = status === 'committed' ? null : this.folder.read(this.receiptName(id));
      return receipt === null
        ? { save: next, applied: true }
        : { save: this.requireSameSave(saved.sealed, receipt), applied: false };
    } catch (failure) {
      throw chained(`Keeping ${status} recovery state for ${saved.sealed.saveId}`, failure);
    }
  }

  retire(saved: PendingSave): void {
    const receipt = { ...saved, input: undefined, retiredDigest: saved.sealed.sealedDigest };
    this.folder.writeDurable(this.receiptName(saved.sealed.saveId), this.encode(receipt));
    this.remove(saved);
  }

  remove(saved: PendingSave): void {
    // Drop the draft reference before unlinking its bytes, so interruption leaves sweepable input.
    this.folder.removeDurable(this.draftName(saved.sealed.saveId));
    if (saved.input) this.folder.removeDurable(saved.input);
  }

  private encode({ sealed: _sealed, ...state }: PendingSave): string {
    return JSON.stringify({ ...state, schema: RECOVERY_SCHEMA });
  }
}
