// What the direct Claude connector needs to read a streamed reply (Anthropic's Messages streaming and errors pages).
import { AnthropicError, APIConnectionError, APIError } from '@anthropic-ai/sdk';
import { Stream } from '@anthropic-ai/sdk/streaming';
import { SERVICE } from '../control';
import { withoutSecrets } from '../domain/errors';
import { ModelError } from './modelError';
import { unreachableError } from './requestRetry';

/** A streamed reply is server-sent events, not the JSON document every other call returns. */
const isEventStream = (response: Response): boolean =>
  (response.headers.get('content-type') ?? '').includes('text/event-stream');

/** Error events that mean the service is busy or slow, as their HTTP statuses do (the errors page). */
const BUSY_EVENTS = new Set(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error']);

/** The busy error event a thrown error is, if it is one: the SDK reports it with no status and keeps its type. */
export const busyEvent = (error: unknown): APIError | undefined =>
  error instanceof APIError && error.status === undefined && BUSY_EVENTS.has(error.type ?? '') ? error : undefined;

/**
 * A busy error event, as the SDK's retry sees it. The SDK reads "timeout" in a connection error's cause as a timed out
 * request and drops the cause, so the cause carries the provider's text only, and the event travels beside it.
 */
export class StreamBusy extends Error {
  constructor(readonly event: APIError) {
    super(event.apiMessage ?? 'The service is busy.');
  }
}

/** A stream that ended without `message_stop`. */
class StreamEnded extends Error {
  constructor() {
    super('The stream ended before message_stop.');
  }
}

/** The SDK retries these, as it does a lost connection: the attempt's body ended without a complete reply. */
export const retryableFault = (error: unknown): boolean =>
  error instanceof APIConnectionError && (error.cause instanceof StreamEnded || error.cause instanceof StreamBusy);

/**
 * An `error` event after the stream's 200 has no HTTP status, so it is read by its type: a busy service is
 * unreachable for now (the app waits and tries again), anything else is a refusal. Both keep the provider's type
 * and exact text.
 */
function streamErrorFailure(error: APIError): ModelError {
  const said = `${SERVICE} said ${error.type}: ${error.apiMessage ?? error.message}`;
  const fields = { providerCode: error.type ?? undefined };
  if (busyEvent(error)) return unreachableError(said, error, fields);
  return new ModelError(said, error, { retryable: false, ...fields });
}

/**
 * What is wrong with a whole streamed reply, read with the SDK's own event reader: a `ModelError` for an answer that
 * is not a stream (a proxy's page or JSON), a retryable error for a busy `error` event or a stream that ended before
 * `message_stop`, nothing for a complete reply. Any other error event is left to the SDK, which raises it.
 */
export async function streamFault(
  body: ArrayBuffer, response: Response, secrets: string[],
): Promise<Error | undefined> {
  if (!isEventStream(response)) {
    const said = withoutSecrets(new TextDecoder().decode(body), secrets);
    return new ModelError(said, said);
  }
  let stopped = false;
  try {
    const replay = new Response(body, response);
    for await (const event of Stream.fromSSEResponse<{ type: string }>(replay, new AbortController())) {
      stopped ||= event.type === 'message_stop';
    }
  } catch (error) {
    const event = busyEvent(error);
    return event && new StreamBusy(event);
  }
  return stopped ? undefined : new StreamEnded();
}

/**
 * A failure the stream helper raises, as the app reads it: a busy event whose retries ran out, an `error` event after
 * the 200, or the helper's own error (a stream with no events). Each keeps its provider text. An HTTP status, a lost
 * connection and anything else are not this, so they are left to the caller.
 */
export function readStreamFailure(error: unknown): ModelError | undefined {
  if (error instanceof APIConnectionError) {
    return error.cause instanceof StreamBusy ? streamErrorFailure(error.cause.event) : undefined;
  }
  if (error instanceof APIError) {
    return error.status === undefined && error.type ? streamErrorFailure(error) : undefined;
  }
  if (error instanceof AnthropicError) return new ModelError(`${SERVICE} said: ${error.message}`, error);
  return undefined;
}
