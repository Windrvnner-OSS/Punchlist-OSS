import { z } from 'zod';
import { chained, expected, isKind } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { PendingEffectAttempts } from './pendingEffectAttempts';
import type { nodeFolder } from './nodeFolder';
import { parsePublishedName, publishedName, readSealedSave, type SealedSave } from './sealedSave';

const State = z.object({
  binding: z.string(),
  bytes: z.string().optional(),
  retiredDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  target: z.string(),
  status: z.enum(['draft', 'pending', 'unpublished', 'stopped-short', 'needs-flush', 'committed', 'refused']),
  cause: z.string().optional(),
  proof: z.string().optional(),
  unflushedTargets: z.array(z.string()).optional(),
  shortLength: z.number().int().nonnegative().optional(),
});
type State = z.infer<typeof State>;
export type PendingSave = Omit<State, 'bytes'> & { sealed: SealedSave };
type PrivateFolder = Pick<ReturnType<typeof nodeFolder>,
  'read' | 'list' | 'publishExclusiveBytes' | 'readPublishedBytes' | 'writeDurable' | 'removeDurable' |
  'publishedHint' | 'sweepWorkingFiles'>;

function parseState(text: string): State {
  return State.parse(JSON.parse(text));
}

function retiredSave(state: State, duplicate?: SealedSave): SealedSave | null {
  if (state.status !== 'committed') throw new Error('Retired recovery is not committed');
  if (!duplicate) return null;
  if (duplicate.sealedDigest !== state.retiredDigest) throw new Error('Recovery already exists with different input');
  return duplicate;
}

function assertIdentity(id: string, state: State, sealed: SealedSave): void {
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
      const state = parseState(text);
      this.assertBinding(id, state);
      const sealed = state.retiredDigest ? retiredSave(state, duplicate) : this.readInput(id, state, duplicate);
      if (!sealed) return null;
      assertIdentity(id, state, sealed);
      const { bytes: _bytes, ...recovery } = state;
      return { ...recovery, sealed };
    } catch (error) {
      throw chained(`Reading recovery save ${id}`, error);
    }
  }

  private inputName(id: string): string {
    return this.draftName(id).replace(/\.json$/, '.sealed');
  }

  // Journal observations can carry whole attachments. Keep the existing sealed frame in binary,
  // separate from the small recovery state that changes on each attempt.
  private keepJournalInput(sealed: SealedSave): void {
    const name = this.inputName(sealed.saveId);
    try {
      this.folder.publishExclusiveBytes(name, sealed.bytes);
    } catch (error) {
      expected(error, 'EEXIST');
      const existing = this.folder.readPublishedBytes(name);
      if (!existing?.equals(sealed.bytes)) throw chained('Journal recovery input differs', error);
    }
  }

  private readInput(id: string, state: State, duplicate?: SealedSave): SealedSave {
    if (parsePublishedName(state.target)?.kind === 'journal') {
      const bytes = this.folder.readPublishedBytes(this.inputName(id));
      if (!bytes) throw new Error('Journal recovery bytes are missing');
      if (duplicate?.bytes.equals(bytes)) return duplicate;
      return readSealedSave(bytes);
    }
    if (state.bytes === undefined) throw new Error('Recovery bytes are missing');
    return readSealedSave(Buffer.from(state.bytes, 'base64'));
  }

  private assertBinding(id: string, state: State): void {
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
    const next: PendingSave = { sealed, binding: this.binding, target: publishedName(sealed), status };
    const name = this.draftName(sealed.saveId);
    const receipt = this.folder.read(this.receiptName(sealed.saveId));
    if (receipt !== null) return { save: this.requireSameSave(sealed, receipt), applied: false };
    if (sealed.kind === 'journal') {
      try {
        this.keepJournalInput(sealed);
      } catch (error) {
        throw chained(`Keeping recovery bytes for ${sealed.saveId}`, error);
      }
    }
    try {
      this.folder.publishExclusiveBytes(name, Buffer.from(this.encode(next)));
      return { save: next, applied: true };
    } catch (error) {
      if (!isKind(error, 'EEXIST')) {
        throw chained(`Keeping recovery bytes for ${sealed.saveId}`, error);
      }
      try {
        const receipt = this.folder.read(this.receiptName(sealed.saveId));
        if (receipt !== null) return { save: this.requireSameSave(sealed, receipt), applied: false };
        const exact = this.folder.readPublishedBytes(name);
        if (exact) return { save: this.requireSameSave(sealed, exact.toString('utf8')), applied: false };
        throw chained('Recovery file is not readable', error);
      } catch (failure) {
        throw chained(`Recovery already exists for ${sealed.saveId}: ${errorText(failure)}`, error);
      }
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
    const { sealed, ...state } = saved;
    const receipt = { ...state, retiredDigest: sealed.sealedDigest };
    this.folder.writeDurable(this.receiptName(sealed.saveId), JSON.stringify(receipt));
    this.remove(sealed);
  }

  remove(sealed: SealedSave): void {
    this.folder.removeDurable(this.draftName(sealed.saveId));
    if (sealed.kind === 'journal') this.folder.removeDurable(this.inputName(sealed.saveId));
  }

  private encode({ sealed, ...state }: PendingSave): string {
    return JSON.stringify({ ...state, bytes: sealed.kind === 'journal' ? undefined : sealed.bytes.toString('base64') });
  }
}
