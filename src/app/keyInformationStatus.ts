import type { Deal } from '../domain/model';
import type { LocalStore } from '../ports';

/** A lookup that finished but left something out says so under this label rather than as a failure (#1739). */
export const LOOKUP_NOTES = 'Key information lookup notes: ';

const failureKey = (dealId: string) => `key-information-write-failure:${dealId}`;

/** A refused deal write cannot carry its own error. Keep that status on this PC until the lookup recovers. */
export function keepKeyInformationWriteFailure(local: LocalStore, deal: Deal, message: string): void {
  local.write(failureKey(deal.id), {
    message, lookupAt: deal.keyInfoAt, savedError: deal.keyInfoError,
  });
}

export function clearKeyInformationWriteFailure(local: LocalStore, dealId: string): void {
  const key = failureKey(dealId);
  if (local.read(key) !== null) local.write(key, null);
}

function localFailure(local: LocalStore, deal: Deal): string | undefined {
  const value = local.read(failureKey(deal.id));
  if (!value || typeof value !== 'object') return;
  const { message, lookupAt, savedError } = value as Record<string, unknown>;
  if (lookupAt === deal.keyInfoAt && savedError === deal.keyInfoError && typeof message === 'string') return message;
}

export function keyInformationError(local: LocalStore, deal: Deal): string | null {
  const message = localFailure(local, deal) ?? deal.keyInfoError;
  if (!message) return null;
  if (message.startsWith(LOOKUP_NOTES)) return message;
  const label = deal.keyInfoAt ? 'Key information lookup failed' : 'Key information not looked up';
  return `${label}: ${message}`;
}
