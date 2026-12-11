import { isKind } from '../domain/errors';
/** A newer schema can carry content this build would drop or contradict. */
export const NEWER = 'This was last changed on a newer version of Punchlist. Update this PC to change it.';
export const CHANGED = 'Changed on another PC since it was read, so nothing was changed';

export function full(error: unknown): boolean {
  const cause = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  return isKind(cause, 'ENOSPC') || cause?.name === 'QuotaExceededError'
    || /ENOSPC|no space|quota/i.test(String(cause?.message));
}
