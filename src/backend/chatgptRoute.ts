/**
 * The ChatGPT account service's rules for a call (#1739), kept apart from the OpenAI-compatible connector that sends it
 * (src/backend/openai.ts, `route: 'chatgpt'`): which request fields it takes, how its event stream is read, and what
 * each failure means. The service answers only as a stream, and a call counts as answered only when the stream ends
 * with its completed event.
 */
import { calledBy } from './providerNamed';
import { classify, errorEnvelope, ModelError } from './modelError';
import {
  busy, credentialRefused, dropBody, readDiagnosticText, readTextKeepingDenial, requestAborted, shouldRetry, unreadBody,
} from './requestRetry';
import type { ReportUse, TokenUse } from './service';
import { expected, withoutSecrets } from '../domain/errors';

/** fields the plan route refuses, so none is sent */
const REFUSED_FIELDS = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent',
  'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation',
  'user', 'previous_response_id',
];
/** where the plan's calls go; fixed, so a bearer token and deal documents never go anywhere else */
export const PLAN_ADDRESS = 'https://api.openai.com/v1';
/** failures that end the call: repeating it, or signing in again, would not help */
const STOPS = new Set([
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_route_not_supported',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
]);

/** a request body with the plan route's rules applied: kept nowhere on the server, answered as a stream */
function planRequest(payload: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...payload, store: false, stream: true };
  for (const field of REFUSED_FIELDS) delete body[field];
  return body;
}

type PlanAttempt =
  | { kind: 'reply'; reply: { ok: true; status: number; text: string } }
  | { kind: 'reply'; reply: { ok: false; status: number; failure: ModelError } }
  | { kind: 'retry'; problem: string; cause?: string };

/**
 * How one answer is read. A usage limit throws (the app's own wait for a service that cannot be reached follows, and
 * the sign-in is kept); a failure that ends the call comes back as an error reply with the service's own words; any
 * other failure
 * is left to the connector's usual handling (undefined). A good answer to a call that streams comes back as the final
 * response, or as a retry when the stream stopped before its last event.
 */
export async function planAttempt(
  who: string, model: string | undefined, response: Response, streamed: boolean, signal: AbortSignal,
  report?: ReportUse, token = '',
): Promise<PlanAttempt | undefined> {
  if (!response.ok) return planFailure(who, model, response, signal, token);
  if (!streamed) return undefined;
  // a body that breaks off is like a stream that stops early: nothing was kept, so the call is simply made again
  const { text: stream, diagnostic } = await planBody(response, signal);
  const final = finalResponse(stream, token);
  if (!final) {
    // Decision (#1739): an ending with no answer was still paid for, so its token counts are reported before the retry.
    // With no counts on it, it is reported as an attempt that has none.
    report?.(endingUsage(stream) ?? { input: 0, output: 0, unreported: 1 });
    return {
      kind: 'retry', problem: `${calledBy(who, model)} stopped answering`,
      cause: diagnostic === undefined ? undefined : withoutSecrets(diagnostic, [token]),
    };
  }
  return { kind: 'reply', reply: { ok: true, status: response.status, text: final } };
}

// the Responses streaming reference's terminal events: the three endings, and an `error` that carries its own code
const TERMINAL_EVENT = /"type"\s*:\s*"(response\.(completed|failed|incomplete)|error)"/;
/** an event ends at a blank line; the event-stream format allows LF, CR and CRLF line ends */
const EVENT_END = /(\r\n|\n|\r){2}/;

/**
 * Whether the stream's last event is whole: a terminal event has been read and a blank line has followed it, wherever
 * in the chunk, as a comment line or another event may share it (#1739). The service may keep the connection open
 * after it, so reading stops there, not only at the end of the body.
 */
function endsAtTerminalEvent(): (piece: string) => boolean {
  let tail = '';
  return (piece) => {
    const joined = tail + piece;
    const marker = TERMINAL_EVENT.exec(joined);
    const from = marker ? marker.index : Math.max(0, joined.length - 64);
    tail = joined.slice(from);
    return !!marker && EVENT_END.test(tail);
  };
}

async function planBody(
  response: Response, signal: AbortSignal,
): Promise<{ text: string; diagnostic?: string }> {
  try {
    return { text: await readTextKeepingDenial(response, signal, endsAtTerminalEvent()) };
  } catch (error) {
    if (signal.aborted || requestAborted(error)) throw error;
    return { text: '', diagnostic: unreadBody(error) };
  }
}

async function planFailure(
  who: string, model: string | undefined, response: Response, signal: AbortSignal, token: string,
): Promise<PlanAttempt | undefined> {
  const copy = response.clone();
  const { text: body, diagnostic: unread } = shouldRetry(response.status, response.headers)
    ? { text: await readPlanRetryText(copy, signal), diagnostic: undefined }
    : await planBody(copy, signal);
  const failure = errorEnvelope(body);
  const code = failure?.code ?? undefined;
  const diagnostic = withoutSecrets(failure?.message ?? unread ?? body, [token]);
  const { status, headers } = response;
  const classified = classify({ provider: 'chatgpt', status, headers, providerCode: code, text: diagnostic });
  if (classified?.reason === 'quota') {
    throw Object.assign(classified, { message: `${calledBy(who, model)} said ${status}: ${diagnostic}` });
  }
  // Sign-in and busy failures stay with the connector. Other 4xx failures are the service's own words.
  if (status < 400 || status >= 500 || credentialRefused(status) || busy(status)) return undefined;
  const stop = !!code && STOPS.has(code);
  if (!stop && classified?.code !== 'toolong' && shouldRetry(status, headers)) return undefined;
  dropBody(response);
  const message = `${calledBy(who, model)} said ${status}${diagnostic ? `: ${diagnostic}` : ''}`;
  const refusal = classified?.code === 'unreachable' || !classified
    ? new ModelError(message, diagnostic, { status, providerCode: code })
    : classified;
  refusal.message = message;
  Object.assign(refusal, { param: failure?.param && /^[\w.[\]-]{1,100}$/.test(failure.param)
    ? failure.param : undefined });
  return { kind: 'reply', reply: { ok: false, status, failure: refusal } };
}

function readPlanRetryText(response: Response, signal: AbortSignal): Promise<string> {
  return readDiagnosticText(response, signal, (error) => {
    if (!signal.aborted && requestAborted(error)) throw error;
    return unreadBody(error);
  });
}

type StreamUsage = {
  input_tokens?: unknown; output_tokens?: unknown; input_tokens_details?: { cached_tokens?: unknown };
};

/** The token counts on a stream's `response.completed` event, when it gives both. */
function endingUsage(stream: string): TokenUse | undefined {
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const event = JSON.parse(line.slice(5)) as { type?: string; response?: { usage?: StreamUsage } };
      const usage = event.type === 'response.completed' ? event.response?.usage : undefined;
      if (typeof usage?.input_tokens === 'number' && typeof usage.output_tokens === 'number') {
        const cached = usage.input_tokens_details?.cached_tokens;
        const cacheRead = typeof cached === 'number' ? { cacheRead: cached } : {};
        return { input: usage.input_tokens, output: usage.output_tokens, ...cacheRead };
      }
    } catch (error) { expected(error, SyntaxError); /* a line cut short is not an ending */ }
  }
  return undefined;
}

/**
 * The response a finished stream ends with, as JSON text, if it has one. Failed and incomplete endings keep their
 * status; a failed one keeps its error code and a redacted diagnostic. A completed ending that carries no
 * output takes the items the stream finished along the way, and with none at all counts as no ending (the call is
 * made again), so an empty answer is never taken for an answer.
 */
function finalResponse(stream: string, token: string): string | undefined {
  const endings: Record<string, string> = {
    'response.completed': 'completed', 'response.failed': 'failed', 'response.incomplete': 'incomplete',
  };
  const finished: unknown[] = [];
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const event = JSON.parse(line.slice(5)) as {
        type?: string; item?: unknown; response?: Record<string, unknown>; code?: unknown; message?: unknown;
      };
      // the Responses streaming reference's `error` event carries `code` and `message` itself, not in a response
      if (event.type === 'error') {
        return ending({ error: { code: event.code, message: event.message } }, 'failed', [], token);
      }
      if (event.type === 'response.output_item.done' && event.item) finished.push(event.item);
      const status = event.type && endings[event.type];
      if (status && event.response) return ending(event.response, status, finished, token);
    } catch (error) { expected(error, SyntaxError); /* a line cut short is not an ending */ }
  }
  return undefined;
}

function ending(
  response: Record<string, unknown>, status: string, finished: unknown[], token: string,
): string | undefined {
  if (status === 'failed') {
    const { code, message } = (response.error as { code?: unknown; message?: unknown } | null) ?? {};
    // Decision: No error is thrown away. The provider's error code is kept as sent (a string), never filtered.
    const kept = typeof code === 'string' ? withoutSecrets(code, [token]) : undefined;
    const diagnostic = typeof message === 'string' ? withoutSecrets(message, [token]) : undefined;
    return JSON.stringify({ ...response, status, error: { code: kept, diagnostic } });
  }
  const output = Array.isArray(response.output) && response.output.length ? response.output : finished;
  if (status === 'completed' && !output.length) return undefined;
  return JSON.stringify({ ...response, status, output });
}

/** the first configured model the signed-in account does not list, if any */
function unofferedModel(catalog: unknown, wanted: string[]): string | undefined {
  const listed = (catalog as { models?: { slug?: string; visibility?: string }[] }).models ?? [];
  const offered = new Set(listed.filter((m) => m.visibility === 'list').map((m) => m.slug));
  return wanted.find((model) => !offered.has(model));
}

/** the Responses body for a route: the plan route's own rules (#1739), else the usual output cap */
export function replyBody(route: string | undefined, payload: Record<string, unknown>, cap: number) {
  return route === 'chatgpt' ? planRequest(payload) : { ...payload, max_output_tokens: cap };
}

/** A reply that failed for length is told apart from other failures, so the app can send less (#1739). */
export function rejectTooLong(
  who: string, route: string | undefined,
  reply: { status?: string; error?: { code?: string; diagnostic?: string } | null },
) {
  if (route !== 'chatgpt' || reply.status !== 'failed') return;
  const said = reply.error?.diagnostic;
  const refusal = classify({
    provider: 'chatgpt', providerCode: reply.error?.code, text: said ?? `${who} said the request is too long`,
  });
  if (refusal?.code !== 'toolong') return;
  refusal.message = said ? `${who} said: ${said}` : `${who} said the request is too long`;
  throw refusal;
}

/** Stops with a plain message when the account is not offered a model the app is set to use (#1739). */
export function assertOffered(who: string, catalog: unknown, wanted: string[]): void {
  const missing = unofferedModel(catalog, wanted);
  if (missing) throw new Error(`${who} does not offer the model '${missing}' to this account`);
}
