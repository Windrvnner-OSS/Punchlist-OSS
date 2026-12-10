import { rejected } from '../domain/result';

/** A newer schema can carry content this build would drop or contradict. */
export const NEWER = 'This was last changed on a newer version of Punchlist. Update this PC to change it.';
export const CHANGED = 'Changed on another PC since it was read, so nothing was changed';

export function full(error: unknown): boolean {
  const cause = error as { code?: unknown; name?: unknown; message?: unknown } | null;
  return cause?.code === 'ENOSPC' || cause?.name === 'QuotaExceededError'
    || /ENOSPC|no space|quota/i.test(String(cause?.message));
}

/** Scope a schema-gate refusal to the saved record, including a deal that is itself the target. */
export function newerRecord(kind: string, recordId: string, scope: string | undefined) {
  const dealId = kind === 'deal' ? recordId : scope;
  return rejected(NEWER, { recordId, ...(dealId === undefined ? {} : { dealId }) });
}
