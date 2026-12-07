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
 * A failed model call, tagged with the provider and the model id it went to (Decision: No error is thrown away).
 * The first tag stays. An error that cannot carry the tag, or a thrown value that is not an error, is kept inside
 * one that can, with its `code`, `status` and `model` copied so callers keep reading them.
 */
export function namedFailure(error: unknown, model: string): unknown {
  const held = (typeof error === 'object' && error !== null ? error : {}) as { provider?: string; model?: string };
  if (held.provider !== undefined) return error;
  const tag = (carrier: { model?: string }) =>
    Object.assign(carrier, { provider: control.models.service, model: carrier.model ?? model });
  // an error with a field that cannot be written is kept inside one that can carry the tag, never half tagged
  if (typeof error === 'object' && error !== null && Object.isExtensible(error) && writable(error, 'provider')
    && writable(error, 'model')) return tag(error);
  return tag(Object.assign(new Error(errorText(error), { cause: error }), copiedFields(error)));
}

/** whether a value's field can be set: the nearest definition of it, its own or inherited, decides */
function writable(value: object, field: string): boolean {
  for (let level: object | null = value; level; level = Object.getPrototypeOf(level)) {
    const found = Object.getOwnPropertyDescriptor(level, field);
    if (found) return found.writable === true || found.set !== undefined;
  }
  return true;
}

/** the fields of a thrown value that callers key on */
const copiedFields = (error: unknown) => {
  const { code, status, model } = (error ?? {}) as { code?: string; status?: number; model?: string };
  return {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(model !== undefined ? { model } : {}),
  };
};

/** an error's words, then the words of each error it names as its cause */
function chainText(error: unknown): string {
  const words = [errorText(error)];
  const seen = new Set<unknown>([error]);
  let inner = (error as { cause?: unknown } | null)?.cause;
  while (inner !== undefined && !seen.has(inner)) {
    seen.add(inner);
    const text = errorText(inner);
    if (text !== words.at(-1)) words.push(text);
    inner = (inner as { cause?: unknown } | null)?.cause;
  }
  return words.join(': ');
}

/** What the service said, with the provider and model id of the call when it was tagged. */
export function causeOf(e: unknown): string {
  const text = chainText(e);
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
  if (!kept.ok) {
    const why = 'cause' in kept.error && kept.error.cause ? ` / ${kept.error.cause}` : '';
    console.error(`failure log not written (${kept.error.message}${why}):`, what, id, causeOf(error));
  }
}
