import { control, PROVIDER } from '../control';
import type { FailureLog } from '../ports/failures';
import { chained, isKind, quotaKind } from '../domain/errors';
import { errorText, fail, type Failure } from '../domain/result';
import { TOO_LONG_ASK, TOO_LONG_REPLY, UNREAD_REPLY } from './limits';
import { writeFailureLine } from './failureLine';
import { isStopCut } from './stopCut';

export const unreachable = (error: unknown) => isKind(error, 'unreachable');

/** A spend cap is an outage for scheduling, but the provider’s own message for display (#450). */
export function quotaFailure(e: unknown) {
  if (!isKind(e, 'unreachable') || quotaKind(e).reason !== 'quota') return undefined;
  return { kind: 'unreachable' as const, reason: 'quota' as const, message: errorText(e) };
}

/** Keep the spend-cap diagnostic beside the display message in model call results (#450). */
export function quotaResult(error: unknown) {
  const quota = quotaFailure(error);
  return quota ? fail({ ...quota, cause: quota.message }) : undefined;
}

// a search out of calls says so; signed out, it says that rather than blame the service
const shortFailure = (e: unknown, what: string) => {
  if (isKind(e, 'unreachable')) {
    const signedOut = (e as { signedOut?: boolean }).signedOut;
    const message = signedOut ? errorText(e) : `${PROVIDER} could not be reached.`;
    return { kind: 'unreachable' as const, message, ...(isStopCut(e) ? { reason: 'stopped' as const } : {}) };
  }
  const message = isKind(e, 'spent') ? errorText(e)
    : isKind(e, 'cutoff') ? TOO_LONG_REPLY : isKind(e, 'toolong') ? TOO_LONG_ASK : what;
  return { kind: 'failed' as const, message };
};

/**
 * A failed model call, tagged with the provider and the model id it went to (Decision: No error is thrown away).
 * The first tag stays. An error that cannot carry the tag, or a thrown value that is not an error, is kept inside
 * one that can, with its `code`, `status` and `model` copied so callers keep reading them.
 */
export function namedFailure(error: unknown, model: string): unknown {
  const held = (typeof error === 'object' && error !== null ? error : {}) as { provider?: string; model?: string };
  if (held.provider !== undefined && held.model !== undefined) return error;
  // the tag is defined on the error itself, so an inherited field or setter cannot refuse it or run
  const tag = (carrier: { model?: string }) => Object.defineProperties(carrier, {
    provider: { value: held.provider ?? control.models.service, writable: true, configurable: true, enumerable: true },
    model: { value: carrier.model ?? model, writable: true, configurable: true, enumerable: true },
  });
  // an error that cannot take the tag is kept inside one that can, never half tagged
  if (typeof error === 'object' && error !== null && Object.isExtensible(error)
    && definable(error, 'provider') && definable(error, 'model')) return tag(error);
  return tag(chained('The model call failed', error));
}

/** whether a field can be defined on the value itself: it is absent there, or its own definition can be replaced */
const definable = (value: object, field: string) =>
  Object.getOwnPropertyDescriptor(value, field)?.configurable !== false;

/** What the service said, with the provider and model id of the call when it was tagged. */
export function causeOf(e: unknown): string {
  return errorText(e);
}

/** The short failure above, with what the service itself said kept beside it: a failure is never blind. */
export const failure = (e: unknown, what: string) => {
  const quota = quotaResult(e);
  if (quota) return quota;
  const short = shortFailure(e, what);
  const cause = causeOf(e);
  return fail<never>(cause === short.message ? short : { ...short, cause });
};

/**
 * A model reply the app refused, with why: the provider and model id it came from, `reason` (what the retry tells the
 * model, such as the ids it named without being given them) and `reply`, the text refused. `reply` is a field, not
 * part of the message, so a cause, a check's `why` and the CLI output never carry a whole reply (Decision: a failure
 * keeps its reason). `said` is what the call's `Unusable` answered; `why` says in words what was wrong when `said`
 * has no reason. A thrown copy leaves `reply` out, so the reply is kept once, on the line of the try it came from.
 */
export function rejectedReply(model: string, reply: string | undefined, said: boolean | string, why = ''): Error {
  const reason = typeof said === 'string' ? said : '';
  const held = reply === undefined ? {} : { reply };
  // `why` is plain words for a refusal the retry does not describe to the model; `reason` can quote what the reply
  // named, so it stays off the message (and every cause made from it) and goes to the failure log by `keepFailure`
  const words = why ? ` ${why}` : '';
  const error = Object.assign(new Error(`The reply could not be used.${words}`), held, reason ? { reason } : {});
  return namedFailure(error, model) as Error;
}

export function emptyReply(model: string): Error {
  return Object.assign(rejectedReply(model, undefined, true, 'It was empty.'), { emptyReply: true });
}

export const isEmptyReply = (error: unknown): boolean =>
  (error as { emptyReply?: boolean } | null | undefined)?.emptyReply === true;

/** A reply that is not the JSON asked for, even after repair: tagged with the model, holding the text as it came. */
export function unreadReply(model: string, reply?: string): Error {
  const held = reply === undefined ? {} : { reply };
  return namedFailure(Object.assign(new Error('The reply could not be read as JSON.'), held), model) as Error;
}

/**
 * Keep a failure that was met and carried on from, so it is never lost (Decision: a failure keeps its reason). Does
 * nothing when the failure log is off; a log that cannot be written never turns the failure into another one.
 */
export function keepFailure(log: FailureLog | undefined, what: string, id: string, error: unknown, at: string): void {
  if (!control.debug.failureLog || !log) return;
  const reply = (error as { reply?: unknown } | null)?.reply;
  // what the retry told the model (the ids its reply named) is kept here with the cause, never in the thrown message
  const reason = (error as { reason?: unknown } | null)?.reason;
  const diagnostic = causeOf(error);
  const cause = `${diagnostic}${typeof reason === 'string' && reason !== 'quota' ? reason : ''}`;
  writeFailureLine(log, { at, what, id, cause, ...(typeof reply === 'string' ? { reply } : {}) }, diagnostic);
}

/** The failure of a reply that could not be used, with `reason` as its cause (Decision: a failure keeps its reason). */
export const notRead = (reason: string) => fail<never>({ kind: 'failed', message: UNREAD_REPLY, cause: reason });

/** The error of a reply that could not be used, saying `unread` as the callers that translate it expect, and why. */
export const unreadBecause = (reason: string): Error =>
  Object.assign(new Error(UNREAD_REPLY, { cause: new Error(reason) }), { code: 'unread' });

/** A failed read kept as a failure of the model call's own kind, with its message and what the service said (#1017). */
export const keptAsFailed = (error: Failure) =>
  fail<never>({
    kind: 'failed',
    message: error.message,
    ...('cause' in error && error.cause !== undefined ? { cause: error.cause } : {}),
  });
