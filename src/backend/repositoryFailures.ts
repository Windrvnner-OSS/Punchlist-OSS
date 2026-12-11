import { isKind } from '../domain/errors';
import { errorText, type Failure } from '../domain/result';

/** A newer schema can carry content this build would drop or contradict. */
export const NEWER = 'This was last changed on a newer version of Punchlist. Update this PC to change it.';
export const CHANGED = 'Changed on another PC since it was read, so nothing was changed';

export function full(error: unknown): boolean {
  const cause = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  return isKind(cause, 'ENOSPC') || cause?.name === 'QuotaExceededError'
    || /ENOSPC|no space|quota/i.test(String(cause?.message));
}

/** Keep the disk-full classification separate from the filesystem diagnostic. */
export function diskFull(error: unknown): Failure {
  return { kind: 'storageFull', message: 'The disk is full', cause: errorText(error) };
}
