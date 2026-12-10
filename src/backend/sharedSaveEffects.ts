import { chained, expected, isKind } from '../domain/errors';
import { errorChainTextWithModel } from '../domain/result';
import type { FollowUpOutcome, FollowUpStatus } from '../ports/conversations';
import { effectCause, effectClaim } from './pendingEffectAttempts';
import type { PendingSave, PendingSaves } from './pendingSaves';
import { bytePlacementPhase } from './publishedBytes';
import { publishedName, type SealedSave } from './sealedSave';
import type { Readback } from './sharedSaveRecovery';
import { classifyPlacement, combineErrors } from './sharedSavePlacement';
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
    id: string, effect: string, run: () => void | Promise<void>,
  ): boolean | Promise<boolean> {
    const saved = this.verifiedSave(id);
    if (!saved) return false;
    const claim = effectClaim(saved.sealed, effect);
    if (!this.grant(claim, id, effect)) return false;
    const result = run();
    return result ? result.then(() => true) : true;
  }

  async dispatchFollowUp(id: string, effect: string, run: () => Promise<FollowUpOutcome>, ready: () => boolean) {
    const saved = this.verifiedSave(id);
    if (!saved) return false;
    const { claim, status } = this.pending.effects.next(saved.sealed, effect);
    if (status.kind !== 'ready' || !ready()) return false;
    try {
      if (!this.grant(claim, id, effect)) return false;
      const result = await run();
      if (result.kind === 'refused') {
        this.release(claim, effect, result.cause);
        return false;
      }
      this.pending.effects.finish(claim);
      return true;
    } catch (error) {
      this.pending.effects.hold(claim, effect, error);
      throw error;
    }
  }

  private release(claim: SealedSave, effect: string, cause: unknown): void {
    const refusal = effectCause(effect, cause);
    try {
      this.pending.effects.release(claim, refusal);
    } catch (error) {
      throw chained(`Keeping the follow-up release receipt failed after refusal: ${refusal}`,
        new AggregateError([error, cause], errorChainTextWithModel(error), { cause: error }));
    }
  }

  private grant(claim: SealedSave, id: string, effect: string): boolean {
    return this.pending.effects.reserve(claim) && this.publishClaim(claim, id, effect);
  }

  private verifiedSave(id: string): PendingSave | null {
    const saved = this.pending.get(id);
    if (saved?.status !== 'committed' || !this.ownsEffects(saved)) return null;
    return this.hasExactProof(saved.proof ?? saved.target, saved.sealed.bytes) ? saved : null;
  }

  effectStatus(id: string, effect: string): FollowUpStatus {
    const saved = this.pending.get(id);
    if (saved?.status !== 'committed') return { kind: 'held', cause: 'The completion is not verified as saved.' };
    const { status } = this.pending.effects.next(saved.sealed, effect);
    return status.kind === 'ready' && !this.ownsEffects(saved)
      ? { kind: 'held', cause: 'Only the saving install can run this follow-up.' } : status;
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
          this.pending.effects.releaseBeforeGrant(claim);
        } catch (release) {
          throw chained(context, combineErrors('Releasing refused claim', failure, release));
        }
      }
      throw chained(context, failure);
    }
    return this.hasExactProof(name, claim.bytes);
  }
}
