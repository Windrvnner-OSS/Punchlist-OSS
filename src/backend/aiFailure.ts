import { control, SERVICE } from '../control';
import type { FailureLog } from '../ports/failures';
import { chained, quotaKind } from '../domain/errors';
import { failureDetails } from '../domain/failureDetails';
import {
  errorCauseWithModel, errorChainTextWithModel, errorText, serviceWords, fail, type Failure,
} from '../domain/result';
import { TOO_LONG_ASK, TOO_LONG_REPLY, UNREAD_REPLY } from './limits';
import { writeFailureLine } from './failureLine';
import { isStopCut } from './stopCut';

export const unreachable = (error: unknown) => (error as { code?: string })?.code === 'unreachable';

/** A spend cap is an outage for scheduling, but the provider’s own message for display (#450). */
export function quotaFailure(e: unknown) {
  if ((e as { code?: string } | null)?.code !== 'unreachable' || quotaKind(e).reason !== 'quota') return undefined;
  const message = errorText(e);
  const cause = serviceWords(e);
  return {
    ...failureDetails(e), kind: 'unreachable' as const, reason: 'quota' as const, message,
    ...(cause === message ? {} : { cause }),
  };
}

// a search out of calls says so; signed out, it says that rather than blame the service
const shortFailure = (e: unknown, what: string) => {
  const quota = quotaFailure(e);
  if (quota) return quota;
  const code = (e as { code?: string })?.code;
  if (code === 'unreachable') {
    const signedOut = (e as { signedOut?: boolean }).signedOut;
    const message = signedOut ? (e as Error).message : `${SERVICE} could not be reached.`;
    return { kind: 'unreachable' as const, message, ...(isStopCut(e) ? { reason: 'stopped' as const } : {}) };
  }
  const message = code === 'spent' ? (e as Error).message.replace(/\.$/, '')
    : code === 'cutoff' ? TOO_LONG_REPLY : code === 'toolong' ? TOO_LONG_ASK : what;
  return { kind: 'failed' as const, message };
};

/**
 * A failed model call, tagged with the provider and the model id it went to (Decision: No error is thrown away).
 * The first tag stays. An error that cannot carry the tag, or a thrown value that is not an error, is kept inside
 * one that can, with its `code`, `status` and `model` copied so callers keep reading them.
 */
export function namedFailure(error: unknown, model: string): unknown {
  const held = (typeof error === 'object' && error !== null ? error : {}) as { provider?: string; model?: string };
  if (held.provider !== undefined) return error;
  // the tag is defined on the error itself, so an inherited field or setter cannot refuse it or run
  const tag = (carrier: { model?: string }) => Object.defineProperties(carrier, {
    provider: { value: control.models.service, writable: true, configurable: true, enumerable: true },
    model: { value: carrier.model ?? model, writable: true, configurable: true, enumerable: true },
  });
  // an error that cannot take the tag is kept inside one that can, never half tagged
  if (typeof error === 'object' && error !== null && Object.isExtensible(error)
    && definable(error, 'provider') && definable(error, 'model')) return tag(error);
  return tag(chained(errorText(error), error));
}

/** whether a field can be defined on the value itself: it is absent there, or its own definition can be replaced */
const definable = (value: object, field: string) =>
  Object.getOwnPropertyDescriptor(value, field)?.configurable !== false;

/** What the service said, with the provider and model id of the call when it was tagged. */
export function causeOf(e: unknown): string {
  return errorCauseWithModel(e);
}

/** The short failure above, with what the service itself said kept beside it: a failure is never blind. */
export const failure = (e: unknown, what: string) => {
  const short = shortFailure(e, what);
  const cause = serviceWords(e);
  return fail<never>({
    ...failureDetails(e), ...short, ...(cause === short.message ? {} : { cause }),
  });
};

// Replies belong to the local failure log, not to an exception that may become another error's cause.
const refusedReplies = new WeakMap<Error, string>();

function withRefusedReply(error: Error, model: string, reply: string | undefined): Error {
  const tagged = namedFailure(error, model) as Error;
  if (reply !== undefined) refusedReplies.set(tagged, reply);
  return tagged;
}

/** The provider, model and retry reason stay on the refusal; only the failure log reads the raw reply. */
export function rejectedReply(model: string, reply: string | undefined, said: boolean | string, why = ''): Error {
  const reason = typeof said === 'string' ? said : '';
  // The retry reason can quote identifiers. It stays separate from the message and the cause.
  const words = why ? ` ${why}` : '';
  const details = reason ? { reason, refusalReason: reason } : {};
  const error = Object.assign(new Error(`The reply could not be used.${words}`), details);
  return withRefusedReply(error, model, reply);
}

export function emptyReply(model: string): Error {
  return Object.assign(rejectedReply(model, undefined, true, 'It was empty.'), { emptyReply: true });
}

export const isEmptyReply = (error: unknown): boolean =>
  (error as { emptyReply?: boolean } | null | undefined)?.emptyReply === true;

/** A reply that is not the JSON asked for, even after repair: tagged with the model, holding the text as it came. */
export function unreadReply(model: string, reply?: string): Error {
  return withRefusedReply(new Error('The reply could not be read as JSON.'), model, reply);
}

/**
 * Keep a failure that was met and carried on from, so it is never lost (Decision: a failure keeps its reason). Does
 * nothing when the failure log is off; a log that cannot be written never turns the failure into another one.
 */
export function keepFailure(log: FailureLog | undefined, what: string, id: string, error: unknown, at: string): void {
  if (!control.debug.failureLog || !log) return;
  const reply = error instanceof Error ? refusedReplies.get(error) : undefined;
  const cause = errorChainTextWithModel(error);
  writeFailureLine(log, { at, what, id, cause, ...(typeof reply === 'string' ? { reply } : {}) });
}

/** The failure of a reply that could not be used, with `reason` as its cause (Decision: a failure keeps its reason). */
export const notRead = (reason: string) => fail<never>({ kind: 'failed', message: UNREAD_REPLY, cause: reason });

/** The error of a reply that could not be used, saying `unread` as the callers that translate it expect, and why. */
export const unreadBecause = (reason: string): Error =>
  Object.assign(new Error(UNREAD_REPLY, { cause: new Error(reason) }), { code: 'unread' });

/** A failed read kept as a failure of the model call's own kind, with its message and what the service said (#1017). */
export const keptAsFailed = (error: Failure) =>
  fail<never>({
    ...failureDetails(error),
    kind: 'failed',
    message: error.message,
    ...('cause' in error && error.cause !== undefined ? { cause: error.cause } : {}),
  });
