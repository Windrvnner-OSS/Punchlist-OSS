// What the direct Claude connector needs to read a streamed reply (Anthropic's Messages streaming and errors pages).
import { AnthropicError, APIConnectionError, APIError } from '@anthropic-ai/sdk';
import { PROVIDER } from '../control';
import { withoutSecrets } from '../domain/errors';
import { ModelError } from './modelError';
import { reportBusyResponse } from './modelGate';
import { requestAborted, unreachableError } from './requestRetry';

/** A streamed reply is server-sent events, not the JSON document every other call returns. */
export const isEventStream = (response: Response): boolean =>
  (response.headers.get('content-type') ?? '').includes('text/event-stream');

/** Error events that mean the service is busy or slow, with the HTTP status each stands for (the errors page). */
const BUSY_EVENTS = new Map([
  ['overloaded_error', 529], ['api_error', 500], ['rate_limit_error', 429], ['timeout_error', 504],
]);

/** A copy of a failure with the key masked, keeping its name, code and own causes, so socket detail survives. */
function maskedCopy(error: unknown, secrets: string[], depth = 0): unknown {
  if (!(error instanceof Error) || depth > 5) return error;
  const cause = maskedCopy(error.cause, secrets, depth + 1);
  const copy = new Error(withoutSecrets(error.message, secrets), cause === undefined ? undefined : { cause });
  return Object.assign(copy, { name: error.name }, 'code' in error ? { code: error.code } : {});
}

/**
 * An `error` event after the stream's 200 has no HTTP status and the SDK does not retry it. A busy type is the service
 * not delivering the reply: it is `unreachable`, which the connector asks again before showing (as the SDK does for a
 * busy status) and which the app does not ask again. Any other type is a refusal. Both keep the provider's type and
 * exact text.
 */
function streamErrorFailure(error: APIError, secrets: string[]): ModelError {
  const said = withoutSecrets(`${PROVIDER} said ${error.type}: ${error.apiMessage ?? error.message}`, secrets);
  const fields = { providerCode: error.type ?? undefined };
  const standsFor = BUSY_EVENTS.get(error.type ?? '');
  if (standsFor) {
    // the gate on parallel model work slows down as it does for the same error as a status; an event names no wait
    reportBusyResponse(standsFor, () => undefined);
    return unreachableError(said, said, fields);
  }
  return new ModelError(said, said, { retryable: false, ...fields });
}

/**
 * A failure the stream helper raises after the reply began, as the app reads it: an `error` event, or the helper's own
 * error for a lost body or a stream that ended early, which is the service not delivering (`unreachable`). Each keeps
 * its provider text. A deadline or stop, an HTTP status and a connection that never opened are not this: they are the
 * connector's own.
 */
export function readStreamFailure(error: unknown, secrets: string[]): ModelError | undefined {
  if (error instanceof APIConnectionError || requestAborted(error)) return undefined;
  if (error instanceof APIError) {
    return error.status === undefined && error.type ? streamErrorFailure(error, secrets) : undefined;
  }
  if (error instanceof AnthropicError) {
    const said = withoutSecrets(`${PROVIDER} said: ${error.message}`, secrets);
    return unreachableError(said, maskedCopy(error, secrets));
  }
  return undefined;
}

/** Text, or the lines of a chunk, with the key masked. */
const masked = (value: unknown, secrets: string[]): unknown => {
  if (typeof value === 'string') return withoutSecrets(value, secrets);
  return Array.isArray(value) ? value.map((item) => masked(item, secrets)) : value;
};

/** The SDK logs a malformed event with its raw data; a provider may echo the key in it, so the key is masked. */
export function redactedLogger(secrets: string[]) {
  const safe = (level: 'debug' | 'info' | 'warn' | 'error') => (...args: unknown[]) =>
    console[level](...args.map((arg) => masked(arg, secrets)));
  return { debug: safe('debug'), info: safe('info'), warn: safe('warn'), error: safe('error') };
}
