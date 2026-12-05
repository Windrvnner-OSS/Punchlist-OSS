/**
 * The ChatGPT account service's rules for a call (#1739), kept apart from the OpenAI-compatible connector that sends it
 * (src/backend/openai.ts, `route: 'chatgpt'`): which request fields it takes, how its event stream is read, and what
 * each failure means. The service answers only as a stream, and a call counts as answered only when the stream ends
 * with its completed event.
 */
import { SERVICE } from '../control';

/** fields the plan route refuses, so none is sent */
const REFUSED_FIELDS = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent',
  'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation',
  'user', 'previous_response_id',
];
/** where the plan's calls go; fixed, so a bearer token and deal documents never go anywhere else */
export const PLAN_ADDRESS = 'https://api.openai.com/v1';
/** the codes this route's own refusals carry */
const ROUTE_CODE = /^(subscription_sharing|chatpass_v2)_/;
const USAGE_LIMIT = 'subscription_sharing_usage_limit_exceeded';
/** failures that end the call: repeating it, or signing in again, would not help */
const STOPS: Record<string, string> = {
  subscription_sharing_user_not_eligible: 'this account cannot use its plan here',
  subscription_sharing_route_not_supported: 'this request is not available on the plan',
  chatpass_v2_scope_not_authorized: 'this account has not allowed the plan to be used',
  chatpass_v2_invalid_authorization_context: 'this account has not allowed the plan to be used',
};

/** a request body with the plan route's rules applied: kept nowhere on the server, answered as a stream */
export function planRequest(payload: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...payload, store: false, stream: true };
  for (const field of REFUSED_FIELDS) delete body[field];
  return body;
}

type PlanAttempt =
  | { kind: 'reply'; reply: { ok: boolean; status: number; text: string } }
  | { kind: 'retry'; problem: string };

/**
 * How one answer is read. A usage limit throws (the app's own wait for a service that cannot be reached follows, and
 * the sign-in is kept); a failure that ends the call comes back as an error reply in neutral words; any other failure
 * is left to the connector's usual handling (undefined). A good answer to a call that streams comes back as the final
 * response, or as a retry when the stream stopped before its last event.
 */
export async function planAttempt(response: Response, streamed: boolean): Promise<PlanAttempt | undefined> {
  if (!response.ok) return planFailure(response);
  if (!streamed) return undefined;
  // a body that breaks off is like a stream that stops early: nothing was kept, so the call is simply made again
  const final = finalResponse(await response.text().catch(() => ''));
  if (!final) return { kind: 'retry', problem: `${SERVICE} stopped answering` };
  return { kind: 'reply', reply: { ok: true, status: response.status, text: final } };
}

async function planFailure(response: Response): Promise<PlanAttempt | undefined> {
  const body = await response.clone().text().catch(() => '');
  const code = errorCode(body);
  if (code === USAGE_LIMIT) throw new Error("the plan's usage limit is reached");
  // Busy, sign-in and other failures are the connector's usual handling. A refusal of this route (403, or one of
  // its own codes) ends the call and is told in neutral words: the service's text is never quoted.
  const refusal = response.status === 403 || (response.status < 500 && ROUTE_CODE.test(code ?? ''));
  if (!refusal || response.status === 401 || response.status === 429) return undefined;
  void response.body?.cancel().catch(() => undefined);
  const message = (code && STOPS[code]) || 'this request is not allowed on the plan';
  const text = JSON.stringify({ error: { message, code, param: fieldOf(body) } });
  return { kind: 'reply', reply: { ok: false, status: response.status, text } };
}

/** the request field a refusal names, when it is a plain field name */
function fieldOf(body: string): string | undefined {
  try {
    const param = (JSON.parse(body) as { error?: { param?: unknown } }).error?.param;
    return typeof param === 'string' && /^[\w.[\]-]{1,100}$/.test(param) ? param : undefined;
  } catch { return undefined; }
}

function errorCode(body: string): string | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } }).error?.code;
    return typeof code === 'string' ? code : undefined;
  } catch { return undefined; }
}

/**
 * The response a finished stream ends with, as JSON text, if it has one. Failed and incomplete endings keep their
 * status; a failed one keeps only a plain error code, never the service's own text. A completed ending that carries no
 * output takes the items the stream finished along the way, and with none at all counts as no ending (the call is
 * made again), so an empty answer is never taken for an answer.
 */
function finalResponse(stream: string): string | undefined {
  const endings: Record<string, string> = {
    'response.completed': 'completed', 'response.failed': 'failed', 'response.incomplete': 'incomplete',
  };
  const finished: unknown[] = [];
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const event = JSON.parse(line.slice(5)) as { type?: string; item?: unknown; response?: Record<string, unknown> };
      if (event.type === 'response.output_item.done' && event.item) finished.push(event.item);
      const status = event.type && endings[event.type];
      if (status && event.response) return ending(event.response, status, finished);
    } catch { /* a line cut short is not an ending */ }
  }
  return undefined;
}

function ending(response: Record<string, unknown>, status: string, finished: unknown[]): string | undefined {
  if (status === 'failed') {
    const code = (response.error as { code?: unknown } | null)?.code;
    const plain = typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
    return JSON.stringify({ ...response, status, error: plain ? { code: plain } : null });
  }
  const output = Array.isArray(response.output) && response.output.length ? response.output : finished;
  if (status === 'completed' && !output.length) return undefined;
  return JSON.stringify({ ...response, status, output });
}

/** the first configured model the signed-in account does not list, if any */
export function unofferedModel(catalog: unknown, wanted: string[]): string | undefined {
  const listed = (catalog as { models?: { slug?: string; visibility?: string }[] }).models ?? [];
  const offered = new Set(listed.filter((m) => m.visibility === 'list').map((m) => m.slug));
  return wanted.find((model) => !offered.has(model));
}
