import type { Deal } from '../domain/model';
import type { LocalStore } from '../ports';

const failureKey = (dealId: string) => `key-information-write-failure:${dealId}`;

/** A refused deal write cannot carry its own error. Keep that status on this PC until a lookup records a result. */
export function keepKeyInformationWriteFailure(local: LocalStore, deal: Deal, message: string): void {
  local.write(failureKey(deal.id), {
    message, lookupAt: deal.keyInfoAt, savedError: deal.keyInfoError,
  });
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
  const label = deal.keyInfoAt ? 'Key information lookup failed' : 'Key information not looked up';
  return `${label}: ${message}`;
}
