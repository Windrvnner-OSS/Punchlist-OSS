import { z } from 'zod';
import { chained, expected, isKind } from '../domain/errors';
import { errorChainTextWithModel } from '../domain/result';
import { noted } from '../ports/errorNotes';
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

const effectAttempt = (claim: SealedSave) => `effect-attempt.${claim.saveId}`;

function draftName(id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid save ID');
  return `pending-save.${id}.json`;
}

// Commit evidence cannot be overwritten by a stale attempt writing the draft path.
const receiptName = (id: string) => `committed-${draftName(id)}`;

function parseState(text: string): State {
  return State.parse(JSON.parse(text));
}

function sealedOf(state: State, duplicate?: SealedSave): SealedSave | null {
  if (state.retiredDigest) {
    if (state.status !== 'committed') throw new Error('Retired recovery is not committed');
    if (!duplicate) return null;
    if (duplicate.sealedDigest !== state.retiredDigest) throw new Error('Recovery already exists with different input');
    return duplicate;
  }
  if (state.bytes === undefined) throw new Error('Recovery bytes are missing');
  return readSealedSave(Buffer.from(state.bytes, 'base64'));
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
  private readonly retired = new Map<string, string>();

  readonly ready: Promise<void>;

  constructor(private readonly folder: PrivateFolder, private readonly binding: string) {
    this.ready = folder.sweepWorkingFiles().catch((error) => noted(error, 'Sweeping private recovery temps'));
  }

  private decode(id: string, text: string, duplicate?: SealedSave): PendingSave | null {
    try {
      const state = parseState(text);
      this.assertBinding(id, state);
      const sealed = sealedOf(state, duplicate);
      if (!sealed) return null;
      assertIdentity(id, state, sealed);
      const { bytes: _bytes, ...recovery } = state;
      return { ...recovery, sealed };
    } catch (error) {
      throw chained(`Reading recovery save ${id}`, error);
    }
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
    return this.folder.read(receiptName(id)) ?? this.folder.read(draftName(id));
  }

  list(onError: (name: string, error: unknown) => void = (_name, error) => { throw error; }): PendingSave[] {
    const names = new Set(this.folder.list());
    return [...names].flatMap((name) => {
      const match = /^(committed-)?pending-save\.([A-Za-z0-9_-]+)\.json$/.exec(name);
      if (!match || (!match[1] && names.has(receiptName(match[2])))) return [];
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
    if (hint && this.retired.get(name) === hint) return null;
    this.retired.delete(name);
    const text = this.folder.read(name);
    if (text === null) return null;
    const entry = this.decode(id, text);
    if (!entry && hint) this.retired.set(name, hint);
    return entry;
  }

  freeze(sealed: SealedSave): PendingSave {
    return this.freezeState(sealed, 'draft').save;
  }

  /** A new save can reserve its first attempt in the same exclusive write that keeps its input. */
  freezeForAttempt(sealed: SealedSave): { save: PendingSave; applied: boolean } {
    const frozen = this.freezeState(sealed, 'pending');
    if (!frozen.applied) return frozen;
    const receipt = this.folder.read(receiptName(sealed.saveId));
    return receipt === null ? frozen : { save: this.requireSameSave(sealed, receipt), applied: false };
  }

  private freezeState(sealed: SealedSave, status: 'draft' | 'pending'): { save: PendingSave; applied: boolean } {
    const next: PendingSave = { sealed, binding: this.binding, target: publishedName(sealed), status };
    const name = draftName(sealed.saveId);
    const receipt = this.folder.read(receiptName(sealed.saveId));
    if (receipt !== null) return { save: this.requireSameSave(sealed, receipt), applied: false };
    try {
      this.folder.publishExclusiveBytes(name, Buffer.from(this.encode(next)));
      return { save: next, applied: true };
    } catch (error) {
      if (!isKind(error, 'EEXIST')) {
        throw chained(`Keeping recovery bytes for ${sealed.saveId}`, error);
      }
      try {
        const receipt = this.folder.read(receiptName(sealed.saveId));
        if (receipt !== null) return { save: this.requireSameSave(sealed, receipt), applied: false };
        const exact = this.folder.readPublishedBytes(name);
        if (exact) return { save: this.requireSameSave(sealed, exact.toString('utf8')), applied: false };
        throw chained('Recovery file is not readable', error);
      } catch (failure) {
        throw chained(`Recovery already exists for ${sealed.saveId}: ${errorChainTextWithModel(failure)}`, error);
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
    const name = status === 'committed' ? receiptName(id) : draftName(id);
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
        ? current.cause : errorChainTextWithModel(error);
      const next = {
        ...current, shortLength: saved.shortLength, unflushedTargets: saved.unflushedTargets,
        proof: saved.proof, status, target, cause,
      };
      this.folder.writeDurable(name, this.encode(next));
      const receipt = status === 'committed' ? null : this.folder.read(receiptName(id));
      return receipt === null
        ? { save: next, applied: true }
        : { save: this.requireSameSave(saved.sealed, receipt), applied: false };
    } catch (failure) {
      throw chained(`Keeping ${status} recovery state for ${saved.sealed.saveId}`, failure);
    }
  }

  /** A crash after this reservation can never authorize another dispatch from this journal. */
  reserveEffect(claim: SealedSave): boolean {
    try {
      this.folder.publishExclusiveBytes(effectAttempt(claim), claim.bytes);
      return true;
    } catch (error) {
      expected(error, 'EEXIST');
      return false;
    }
  }

  effectStatus(claim: SealedSave): 'done' | 'held' | 'ready' {
    const attempt = effectAttempt(claim);
    if (claim.bytes.equals(this.folder.readPublishedBytes(`${attempt}.done`) ?? Buffer.alloc(0))) return 'done';
    return this.folder.readPublishedBytes(attempt) === null ? 'ready' : 'held';
  }

  finishEffect(claim: SealedSave): void {
    this.folder.publishExclusiveBytes(`${effectAttempt(claim)}.done`, claim.bytes);
  }

  releaseRefusedEffect(claim: SealedSave): void {
    this.folder.removeDurable(effectAttempt(claim));
  }

  retire(saved: PendingSave): void {
    const { sealed, ...state } = saved;
    const receipt = { ...state, retiredDigest: sealed.sealedDigest };
    this.folder.writeDurable(receiptName(sealed.saveId), JSON.stringify(receipt));
    this.folder.removeDurable(draftName(sealed.saveId));
  }

  remove(id: string): void {
    this.folder.removeDurable(draftName(id));
  }

  private encode({ sealed, ...state }: PendingSave): string {
    return JSON.stringify({ ...state, bytes: sealed.bytes.toString('base64') });
  }
}
