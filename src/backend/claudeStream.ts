// What the direct Claude connector needs to read a streamed reply (Anthropic's Messages streaming and errors pages).
import { AnthropicError, APIConnectionError, APIError } from '@anthropic-ai/sdk';
import { SERVICE } from '../control';
import { withoutSecrets } from '../domain/errors';
import { ModelError } from './modelError';

/** A streamed reply is server-sent events, not the JSON document every other call returns. */
export const isEventStream = (response: Response): boolean =>
  (response.headers.get('content-type') ?? '').includes('text/event-stream');

/** Error events that mean the service is busy or slow, as their HTTP statuses do (the errors page). */
const BUSY_EVENTS = new Set(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error']);

/**
 * An `error` event after the stream's 200 has no HTTP status and the SDK does not retry it. A busy type is a failure
 * that asking again can cure, so the retry policy every AI call has (retry.ts) asks again quietly and shows it only
 * when those retries are used up; any other type is a refusal. Both keep the provider's type and exact text.
 */
function streamErrorFailure(error: APIError, secrets: string[]): ModelError {
  const said = withoutSecrets(`${SERVICE} said ${error.type}: ${error.apiMessage ?? error.message}`, secrets);
  const fields = { providerCode: error.type ?? undefined };
  if (BUSY_EVENTS.has(error.type ?? '')) return new ModelError(said, said, fields);
  return new ModelError(said, said, { retryable: false, ...fields });
}

/**
 * A failure the stream helper raises after the reply began, as the app reads it: an `error` event, or the helper's own
 * error for a lost body or a stream that ended early. Each keeps its provider text and is asked again by the retry
 * policy. An HTTP status and a connection that never opened are not this: they are the connector's own.
 */
export function readStreamFailure(error: unknown, secrets: string[]): ModelError | undefined {
  if (error instanceof APIConnectionError) return undefined;
  if (error instanceof APIError) {
    return error.status === undefined && error.type ? streamErrorFailure(error, secrets) : undefined;
  }
  if (error instanceof AnthropicError) {
    const said = withoutSecrets(`${SERVICE} said: ${error.message}`, secrets);
    return new ModelError(said, said);
  }
  return undefined;
}
