/**
 * What a North chat reply that did not finish says, as errors that keep North's own words (decisions: No error is
 * thrown away): its `finish_reason`, and the `error` object's code, message and context.
 */
import { PROVIDER_NAMES } from '../control';
import { withoutSecrets } from '../domain/errors';
import { cutOff } from './limits';

/** North's chat `error` object (NorthChatError): its code, message and context are all kept in the failure */
export interface NorthChatError {
  message?: string;
  error_code?: string;
  context?: unknown;
}

/** the reasons North's reference lists for a chat that did not finish, each named in the failure */
export function requireFinished(
  finish: string | undefined, toolCalls: number, secrets: string[], refusal?: NorthChatError | null,
  messageErrors = '',
): void {
  // `finish_reason` is optional in the reference and says nothing of an absent one: the reply stands unless it
  // carries an `error`
  if (finish === undefined && !refusal && !messageErrors) return;
  if (finish === 'COMPLETE' || finish === 'STOP_SEQUENCE' || (finish === 'TOOL_CALL' && toolCalls)) return;
  const said = `${PROVIDER_NAMES.north} did not finish the reply (${finishedWith(finish, refusal)}${messageErrors})`;
  throw new Error(withoutSecrets(said, secrets));
}

/** the finish reason, and the `error` North sent with it (code, message and context, all kept) */
function finishedWith(finish: string | undefined, refusal?: NorthChatError | null): string {
  const code = refusal?.error_code ? ` ${refusal.error_code}` : '';
  const message = refusal?.message ? `: ${refusal.message}` : '';
  const context = refusal?.context === undefined ? '' : ` (context: ${JSON.stringify(refusal.context)})`;
  return `${finish ?? 'no finish reason'}${code}${message}${context}`;
}

/** a reply cut off at `MAX_TOKENS`: the reply's `error` object rides with the reason, as in any unfinished chat */
export function lengthCutOff(
  finish: string, error: NorthChatError | null | undefined, secrets: string[], text: string, messageErrors = '',
) {
  const said = `${PROVIDER_NAMES.north}'s reply was cut off at its length limit (${finishedWith(finish, error)}${
    messageErrors})`;
  return cutOff(withoutSecrets(said, secrets), text);
}

/** the fields of North's HTTP error body (`NorthErrorResponse`) beyond its code and message, as named there */
export interface NorthErrorFields {
  error_type?: string;
  request_id?: string;
  trace_id?: string | null;
  details?: unknown;
}

/** ` (error_type: …, request_id: …, trace_id: …, details: {…})` for the fields the body carried, else nothing */
export function northErrorFields(body: NorthErrorFields): string {
  const named = (['error_type', 'request_id', 'trace_id', 'details'] as const)
    .filter((name) => body[name] !== undefined && body[name] !== null)
    .map((name) => `${name}: ${typeof body[name] === 'string' ? body[name] : JSON.stringify(body[name])}`);
  return named.length ? ` (${named.join(', ')})` : '';
}

/** An assistant message's own `error` and `error_context` (NorthAssistantMessage), kept beside the reply's `error`. */
export function assistantMessageErrors(
  messages: { error?: string | null; error_context?: Record<string, unknown> | null }[],
): string {
  return messages.map((m) => {
    const context = m.error_context ? ` (error_context: ${JSON.stringify(m.error_context)})` : '';
    return m.error || m.error_context ? `; message error: ${m.error ?? ''}${context}` : '';
  }).join('');
}
