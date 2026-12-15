import { PROVIDER } from '../control';
import type { Failure } from './result';

/** #1739: Word key failures from their known causes. Spend caps show the provider’s message (#450). */
export function keyFailureMessage(kind: Failure['kind'], reason?: string, said?: string): string {
  if (kind === 'unreachable' && reason === 'quota' && said !== undefined) return said;
  if (kind === 'invalid') {
    if (reason === 'malformedKey') return 'That is not an API key.';
    return `${PROVIDER} didn’t accept that key.`;
  }
  if (kind === 'unreachable' && reason !== 'keyUnchecked') return `${PROVIDER} can’t be reached.`;
  if (kind === 'failed' && reason === 'keyDisabled') return 'Signing in with an API key is turned off.';
  return `${PROVIDER} couldn’t check that key.`;
}
