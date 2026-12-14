// What the direct Claude connector needs to read a streamed reply (Anthropic's Messages streaming and errors pages).
import { APIError } from '@anthropic-ai/sdk';
import { SERVICE } from '../control';
import { ModelError } from './modelError';
import { unreachableError } from './requestRetry';

/** A streamed reply is server-sent events, not the JSON document every other call returns. */
export const isEventStream = (response: Response): boolean =>
  (response.headers.get('content-type') ?? '').includes('text/event-stream');

/** Error events that mean the service is busy or slow, as their HTTP statuses do (the errors page). */
const BUSY_EVENTS = new Set(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error']);

/** The busy error event a thrown error is, if it is one: the SDK reports it with no status and keeps its type. */
export const busyEvent = (error: unknown): APIError | undefined =>
  error instanceof APIError && error.status === undefined && BUSY_EVENTS.has(error.type ?? '') ? error : undefined;

/**
 * An `error` event after the stream's 200 has no HTTP status and the SDK does not retry it, so it is read by its
 * type: a busy service is unreachable for now (the app waits and tries again), anything else is a refusal. Both
 * keep the provider's type and exact text.
 */
export function streamErrorFailure(error: APIError): ModelError {
  const said = `${SERVICE} said ${error.type}: ${error.apiMessage ?? error.message}`;
  const fields = { providerCode: error.type ?? undefined };
  if (busyEvent(error)) return unreachableError(said, error, fields);
  return new ModelError(said, error, { retryable: false, ...fields });
}
