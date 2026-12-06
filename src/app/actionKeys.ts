import { fail, type Result } from '../domain/result';

import type { CommandReceipt } from './command';
type Identity = { idempotencyKey?: string; submissionId?: string };
type Reservation = { keys: string[]; opId?: string };

export const commandBusy = () => fail({ kind: 'rejected', reason: 'busy', message: 'Already in progress' });

/** #1739: Canonical targets and submission identities are used only while work is pending. */
function derivedKey(name: string, input: unknown, submissionId?: string): string | undefined {
  const { dealId, questionId, findingId, replace, over } = (input ?? {}) as Record<string, unknown>;
  switch (name) {
    case 'RequestDraft':
      return JSON.stringify([name, dealId, questionId]);
    case 'Reassess':
      return JSON.stringify([name, dealId, findingId]);
    case 'AcceptDraft':
      return JSON.stringify([name, dealId, questionId, replace === true, over]);
    case 'CreateQuestion':
    case 'ImportQuestions':
      return submissionId === undefined ? undefined : JSON.stringify([name, dealId, submissionId]);
  }
}

/** #1739: Explicit workflow keys and transient command identities share one reservation per Store. */
export class ActionKeys {
  private readonly pending = new Map<string, Reservation>();

  /** #1739: A saved discard ends this draft's pending intent even if its model response is still in flight. */
  discardDraft(input: { dealId: string; questionId: string }, opId: string) {
    const key = 'derived:' + derivedKey('RequestDraft', input);
    const reservation = this.pending.get(key);
    if (reservation?.opId === opId) this.release(reservation);
  }

  private release(reservation: Reservation) {
    for (const key of reservation.keys) {
      if (this.pending.get(key) === reservation) this.pending.delete(key);
    }
  }

  async run(
    name: string, input: unknown, identity: Identity,
    execute: (queued?: (opId: string) => void) => Promise<Result<CommandReceipt>>,
    settled: (opId: string) => Promise<void>,
  ): Promise<Result<CommandReceipt>> {
    const derived = derivedKey(name, input, identity.submissionId);
    const keys: string[] = [];
    if (derived !== undefined) keys.push('derived:' + derived);
    if (identity.idempotencyKey) keys.push('explicit:' + identity.idempotencyKey);
    if (!keys.length) return execute();
    if (keys.some((key) => this.pending.has(key))) {
      return commandBusy();
    }
    const reservation: Reservation = { keys };
    for (const key of keys) this.pending.set(key, reservation);
    const release = () => this.release(reservation);
    let waitsForEffect = false;
    try {
      const result = await execute((opId) => {
        reservation.opId = opId;
      });
      // #1739: An unchanged Reassess receipt can still have a model effect.
      if (result.ok && (name === 'RequestDraft' || name === 'Reassess')) {
        void settled(result.value.opId).then(release, release);
        waitsForEffect = true;
      }
      return result;
    } finally {
      if (!waitsForEffect) release();
    }
  }
}
