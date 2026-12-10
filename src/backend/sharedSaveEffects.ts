import { chained, expected, isKind } from '../domain/errors';
import type { PendingSave, PendingSaves } from './pendingSaves';
import { bytePlacementPhase } from './publishedBytes';
import { publishedName, sealSave, type SealedSave } from './sealedSave';
import type { Readback } from './sharedSaveRecovery';
import { classifyPlacement, combineErrors } from './sharedSavePlacement';
import { hashBytes } from './verifiedDocumentBytes';

function effectClaim(save: PendingSave, effect: string) {
  const claimId = hashBytes(Buffer.from(JSON.stringify([save.sealed.saveId, effect])));
  return sealSave('effect', save.sealed.scope, claimId, [], Buffer.from(effect));
}

export class SharedSaveEffects {
  constructor(
    private readonly pending: PendingSaves,
    private readonly ownsEffects: (save: PendingSave) => boolean,
    private readonly publish: (name: string, bytes: Buffer) => void,
    private readonly inspect: (name: string, wanted: Buffer) => { kind: Readback; error?: unknown },
    private readonly hasExactProof: (name: string, wanted: Buffer) => boolean,
  ) {}

  /** Only this successful exclusive creator may dispatch. Reading an old claim cannot authorize dispatch. */
  dispatch(
    id: string, effect: string, run: () => void | Promise<void>, receipt = false, ready?: () => boolean,
  ): boolean | Promise<boolean> {
    const claim = this.claimFor(id, effect);
    // Check live dispatch preconditions after proof and immediately before consuming the claim.
    if (!claim || ready?.() === false) return false;
    if (!this.pending.reserveEffect(claim) || !this.publishClaim(claim, id, effect)) return false;
    const result = run();
    const finished = () => {
      if (receipt) this.pending.finishEffect(claim);
      return true;
    };
    return result ? result.then(finished) : finished();
  }

  private claimFor(id: string, effect: string): SealedSave | null {
    const saved = this.pending.get(id);
    if (saved?.status !== 'committed' || !this.ownsEffects(saved)) return null;
    if (!this.hasExactProof(saved.proof ?? saved.target, saved.sealed.bytes)) return null;
    return effectClaim(saved, effect);
  }

  effectStatus(id: string, effect: string): 'done' | 'held' | 'ready' {
    const saved = this.pending.get(id);
    if (!saved || saved.status !== 'committed') return 'held';
    const status = this.pending.effectStatus(effectClaim(saved, effect));
    return status === 'ready' && !this.ownsEffects(saved) ? 'held' : status;
  }

  private publishClaim(claim: SealedSave, id: string, effect: string): boolean {
    const name = publishedName(claim);
    try {
      this.publish(name, claim.bytes);
    } catch (error) {
      const proof = this.inspect(name, claim.bytes);
      if (isKind(error, 'EEXIST') && proof.kind === 'exact') {
        expected(error, 'EEXIST');
        return false;
      }
      const context = `Claiming effect ${effect} for ${id}`;
      const failure = proof.error ? combineErrors(context, error, proof.error) : error;
      if (classifyPlacement(error, bytePlacementPhase(error), proof.kind) === 'refused') {
        try {
          this.pending.releaseRefusedEffect(claim);
        } catch (release) {
          throw chained(context, combineErrors('Releasing refused claim', failure, release));
        }
      }
      throw chained(context, failure);
    }
    return this.hasExactProof(name, claim.bytes);
  }
}
