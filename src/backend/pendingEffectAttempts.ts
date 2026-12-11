import { expected } from '../domain/errors';
import { errorText } from '../domain/result';
import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import type { FollowUpStatus } from '../ports/conversations';
import type { nodeFolder } from './nodeFolder';
import { sealSave, type SealedSave } from './sealedSave';

type Folder = Pick<ReturnType<typeof nodeFolder>, 'publishExclusiveBytes' | 'readPublishedBytes' | 'removeDurable'>;

// Follow-up claims already publish their sealed bytes directly. They are not pending-save state.
const attemptName = (claim: SealedSave) => `effect-attempt.${claim.saveId}`;

export function effectClaim(save: SealedSave, effect: string, generation = 0) {
  const key = sha256(JSON.stringify([save.saveId, effect]));
  const id = generation === 0 ? key :
    sha256(JSON.stringify(['effect-generation', key, generation]));
  return sealSave('effect', save.scope, id, [], Buffer.from(effect));
}

const outcomeUnknown = 'An earlier run failed after starting and its outcome was not verified.';

export class PendingEffectAttempts {
  private readonly holds = new Map<string, string>();

  constructor(private readonly folder: Folder) {}

  /** Read exact private releases in order. No other evidence grants a fresh generation. */
  next(save: SealedSave, effect: string): { claim: SealedSave; status: FollowUpStatus } {
    let lastCause: string | undefined;
    for (let generation = 0; ; generation++) {
      const claim = effectClaim(save, effect, generation);
      try {
        const status = this.inspect(claim, lastCause);
        if (status.kind !== 'released') return { claim, status };
        lastCause = status.cause;
      } catch (error) {
        const readFailure = effectCause(effect, error);
        const held = this.holds.get(claim.saveId);
        const cause = held ? `${held}: ${readFailure}` : readFailure;
        return { claim, status: { kind: 'held', cause } };
      }
    }
  }

  private inspect(claim: SealedSave, cause?: string): FollowUpStatus | { kind: 'released'; cause: string } {
    const name = attemptName(claim);
    const done = this.folder.readPublishedBytes(`${name}.done`);
    const release = this.folder.readPublishedBytes(`${name}.released`);
    if (done !== null) {
      if (done.equals(claim.bytes) && release === null) return { kind: 'done' };
      throw new Error('Conflicting or invalid follow-up receipts');
    }
    const attempt = this.folder.readPublishedBytes(name);
    // A receipt whose write threw does not clear this process's hold, even if its bytes landed.
    const held = this.holds.get(claim.saveId);
    if (held && attempt !== null) return { kind: 'held', cause: held };
    if (release !== null) {
      if (!attempt?.equals(claim.bytes)) throw new Error('Release receipt has no exact attempt');
      return { kind: 'released', cause: releaseCause(claim, release) };
    }
    if (attempt !== null) return { kind: 'held', cause: outcomeUnknown };
    return { kind: 'ready', cause };
  }

  reserve(claim: SealedSave): boolean {
    try {
      this.folder.publishExclusiveBytes(attemptName(claim), claim.bytes);
      this.holds.delete(claim.saveId);
      return true;
    } catch (error) {
      expected(error, 'EEXIST');
      return false;
    }
  }

  releaseBeforeGrant(claim: SealedSave): void {
    this.folder.removeDurable(attemptName(claim));
  }

  finish(claim: SealedSave): void {
    this.folder.publishExclusiveBytes(`${attemptName(claim)}.done`, claim.bytes);
  }

  release(claim: SealedSave, cause: string): void {
    this.folder.publishExclusiveBytes(`${attemptName(claim)}.released`, releaseBytes(claim, cause));
  }

  hold(claim: SealedSave, effect: string, error: unknown): string {
    const cause = effectCause(effect, error);
    this.holds.set(claim.saveId, cause);
    return cause;
  }
}

function releaseBytes(claim: SealedSave, cause: string): Buffer {
  return Buffer.from(JSON.stringify([claim.sealedDigest, cause]));
}

function releaseCause(claim: SealedSave, receipt: Buffer): string {
  const data: unknown = JSON.parse(receipt.toString());
  if (!Array.isArray(data) || typeof data[1] !== 'string' || !receipt.equals(releaseBytes(claim, data[1]))) {
    throw new Error('Invalid follow-up release receipt');
  }
  return data[1];
}

export function effectCause(effect: string, error: unknown): string {
  const what = `Saved follow-up ${effect}`;
  noted(error, what);
  return errorText(error);
}
