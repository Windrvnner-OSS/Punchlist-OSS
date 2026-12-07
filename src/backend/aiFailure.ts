import { control, SERVICE } from '../control';
import type { FailureLog } from '../ports/failures';
import { errorText, fail } from '../domain/result';
import { TOO_LONG_ASK, TOO_LONG_REPLY } from './limits';

// a search out of calls says so; signed out, it says that rather than blame the service
const shortFailure = (e: unknown, what: string) => {
  const code = (e as { code?: string })?.code;
  if (code === 'unreachable') {
    const signedOut = (e as { signedOut?: boolean }).signedOut;
    const message = signedOut ? (e as Error).message : `${SERVICE} could not be reached.`;
    return { kind: 'unreachable' as const, message };
  }
  const message = code === 'spent' ? (e as Error).message.replace(/\.$/, '')
    : code === 'cutoff' ? TOO_LONG_REPLY : code === 'toolong' ? TOO_LONG_ASK : what;
  return { kind: 'failed' as const, message };
};

/**
 * A failed model call, tagged with the provider and the model id it went to (Decision: a failure keeps its reason).
 * The first tag stays. A thrown value that is not an object is returned as it is.
 */
export function namedFailure(error: unknown, model: string): unknown {
  const tagged = error as { provider?: string; model?: string } | null;
  if (tagged && typeof tagged === 'object' && (tagged.provider !== undefined || tagged.model !== undefined)) {
    return error;
  }
  // an error that cannot carry the tag, or a thrown value that is not one, is kept inside one that can
  const carrier = typeof error === 'object' && error !== null && Object.isExtensible(error) ? error
    : Object.assign(new Error(errorText(error), { cause: error }), pick(error));
  return Object.assign(carrier, { provider: control.models.service, model });
}

/** the `code` and `status` of a thrown value, which callers key on */
const pick = (error: unknown) => {
  const { code, status } = (error ?? {}) as { code?: string; status?: number };
  return { ...(code !== undefined ? { code } : {}), ...(status !== undefined ? { status } : {}) };
};

/** What the service said, with the provider and model id of the call when it was tagged. */
export function causeOf(e: unknown): string {
  const inner = (e as { cause?: unknown } | null)?.cause;
  const own = errorText(e);
  const text = inner === undefined || errorText(inner) === own ? own : `${own}: ${errorText(inner)}`;
  const tagged = e as { provider?: string; model?: string } | null;
  return tagged?.provider ? `${tagged.provider} (${tagged.model}): ${text}` : text;
}

/** The short failure above, with what the service itself said kept beside it: a failure is never blind. */
export const failure = (e: unknown, what: string) => {
  const short = shortFailure(e, what);
  const cause = causeOf(e);
  return fail<never>(cause === short.message ? short : { ...short, cause });
};

/**
 * Keep a failure that was met and carried on from, so it is never lost (Decision: a failure keeps its reason). Does
 * nothing when the failure log is off; a log that cannot be written never turns the failure into another one.
 */
export function keepFailure(log: FailureLog | undefined, what: string, id: string, error: unknown, at: string): void {
  if (!control.debug.failureLog || !log) return;
  const kept = log.record({ at, what, id, cause: causeOf(error) });
  if (!kept.ok) console.error(`failure log not written (${kept.error.message}):`, what, id, causeOf(error));
}
