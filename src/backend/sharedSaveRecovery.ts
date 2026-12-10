import { chained } from '../domain/errors';
import type { PendingSave } from './pendingSaves';
import { readSealedSave } from './sealedSave';

export type Readback = 'missing' | 'exact' | 'different' | 'invalid' | 'unverified';
type AttemptReadback = Readback | 'no-writer' | 'exact-unflushed';
export type AttemptProof = { kind: AttemptReadback; error?: unknown };

type RecoverableState = Extract<PendingSave['status'], 'pending' | 'stopped-short' | 'needs-flush'>;
type RecoveryAction = 'commit' | 'attempt' | 'fresh' | 'hold';

// Other exact physical copies can prove commitment before any non-commit action runs.
export const recoveryActions = {
  pending: {
    exact: 'commit', 'exact-unflushed': 'fresh', missing: 'attempt', different: 'attempt', invalid: 'attempt',
    unverified: 'attempt', 'no-writer': 'attempt',
  },
  'stopped-short': {
    exact: 'commit', 'exact-unflushed': 'fresh', missing: 'fresh', different: 'attempt', invalid: 'fresh',
    unverified: 'fresh', 'no-writer': 'fresh',
  },
  'needs-flush': {
    exact: 'commit', 'exact-unflushed': 'fresh', missing: 'fresh', different: 'fresh', invalid: 'fresh',
    unverified: 'hold', 'no-writer': 'fresh',
  },
} satisfies Record<RecoverableState, Record<AttemptReadback, RecoveryAction>>;

/** Abandoned names (including in-namespace renames) stay blocked through commitment, until receipt retirement. */
export function unflushedTargets(save: PendingSave, blockTarget = false): string[] {
  const previous = save.unflushedTargets ?? [];
  if (!blockTarget && save.status !== 'needs-flush') return previous;
  return previous.includes(save.target) ? previous : [...previous, save.target];
}

export function inspectPublished(
  read: () => Buffer | null, name: string, wanted: Buffer,
): { kind: Readback; error?: unknown } {
  let bytes: Buffer | null;
  try {
    bytes = read();
  } catch (error) {
    return { kind: 'unverified', error: chained(`Reading placement ${name}`, error) };
  }
  if (!bytes) return { kind: 'missing' };
  if (wanted.equals(bytes)) return { kind: 'exact' };
  try {
    readSealedSave(bytes);
    return { kind: 'different' };
  } catch (error) {
    return { kind: 'invalid', error: chained(`Verifying placement ${name}`, error) };
  }
}
