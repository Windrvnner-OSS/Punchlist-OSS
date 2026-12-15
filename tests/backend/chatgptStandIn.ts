/** The ChatGPT account service's Responses endpoint in memory: it enforces the plan route's request rules (#1739). */
import { tokenHolder } from '../../src/backend/signInToken';

type Item = Record<string, any>;
/** what a call is answered with: text, a status error, a stream cut short, or a failed or incomplete ending */
export type Plan =
  | { text: string }
  | {
    calls: { id: string; name: string; arguments: string }[];
    /** a reasoning item comes first, as a reasoning model sends it */
    reasoning?: true;
    /** the completed event carries no output: the calls come only from the finished items */
    viaItems?: true;
  }
  | { status: number; error: { code: string; message?: string; param?: string }; retryAfter?: string }
  | { status: number; detail: string }
  | { drop: true }
  | { cut: true; partial?: string }
  | { failed: string; code?: string }
  /** the stream carries an `error` event (code, message) and ends, with no `response.failed` after it */
  | { errorEvent: { code: string; message: string } }
  | { itemsOnly: string }
  | { emptyCompleted: true; withUsage?: boolean; cached?: number }
  | { incomplete: 'max_output_tokens' | 'content_filter'; partial?: string; withUsage?: boolean };

const FORBIDDEN = [
  'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent',
  'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation',
  'user', 'previous_response_id',
];

const event = (type: string, data: Item) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
function stream(reply: Exclude<Plan, { status: number } | { drop: true }>) {
  const created = event('response.created', { response: { id: 'resp_1', status: 'in_progress' } });
  if ('cut' in reply) return created + event('response.output_text.delta', { delta: reply.partial ?? 'par' });
  if ('errorEvent' in reply) return created + event('error', reply.errorEvent);
  if ('failed' in reply) {
    const response = { id: 'resp_1', status: 'failed', error: { message: reply.failed, code: reply.code } };
    return created + event('response.failed', { response });
  }
  const usage = { input_tokens: 5, output_tokens: 3 };
  if ('calls' in reply) {
    const calls = reply.calls.map((c) => ({
      type: 'function_call', call_id: c.id, name: c.name, arguments: c.arguments,
    }));
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'encrypted-thoughts' };
    const output = reply.reasoning ? [reasoning, ...calls] : calls;
    const response = { id: 'resp_1', status: 'completed', output: reply.viaItems ? [] : output, usage };
    return created + output.map((item) => event('response.output_item.done', { item })).join('')
      + event('response.completed', { response });
  }
  if ('incomplete' in reply) {
    const output = [message(reply.partial ?? 'part')];
    return created + event('response.incomplete', {
      response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: reply.incomplete }, output,
        usage: reply.withUsage ? usage : undefined },
    });
  }
  if ('itemsOnly' in reply) {
    const done = event('response.output_item.done', { item: message(reply.itemsOnly) });
    const response = { id: 'resp_1', status: 'completed', output: [] };
    return created + done + event('response.completed', { response });
  }
  if ('emptyCompleted' in reply) {
    const details = reply.cached === undefined ? {} : { input_tokens_details: { cached_tokens: reply.cached } };
    const response = {
      id: 'resp_1', status: 'completed', output: [], usage: reply.withUsage ? { ...usage, ...details } : undefined,
    };
    return created + event('response.completed', { response });
  }
  const response = { id: 'resp_1', status: 'completed', output: [message(reply.text)], usage };
  return created + event('response.completed', { response });
}

function planResponse(reply: Plan) {
  if ('detail' in reply) return Response.json({ detail: reply.detail }, { status: reply.status });
  if ('status' in reply) {
    const headers = reply.retryAfter ? { 'retry-after': reply.retryAfter } : undefined;
    return Response.json({ error: reply.error }, { status: reply.status, headers });
  }
  if ('drop' in reply) {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: x\n'));
        controller.error(new Error('reset'));
      },
    });
    return new Response(body, { status: 200 });
  }
  return new Response(stream(reply), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** the call ids of `function_call` items that no later `function_call_output` answers, as the Responses API requires */
function unansweredCalls(input: Item[]): string[] {
  const answered = new Set(input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id));
  return input.filter((i) => i.type === 'function_call' && !answered.has(i.call_id)).map((i) => i.call_id);
}

export function planServer(
  replies: Plan[] = [], models = ['plan-small', 'plan-mid', 'plan-large'], answer?: (body: Item) => Plan,
) {
  const sent: { path: string; method: string; body: Item; auth: string }[] = [];
  const queue = [...replies];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    const body = request.method === 'POST' ? await request.json() as Item : {};
    sent.push({ path, method: request.method, body, auth: request.headers.get('authorization') ?? '' });
    if (path === '/v1/models') return Response.json({ models: models.map((slug) => ({ slug, visibility: 'list' })) });
    if (path !== '/v1/responses' || request.method !== 'POST') {
      return Response.json({ error: { message: 'no such route' } }, { status: 404 });
    }
    const bad = FORBIDDEN.find((field) => field in body);
    if (bad || body.store !== false || body.stream !== true || !Array.isArray(body.input)
      || body.input.some((item: Item) => item.role === 'system')) {
      const error = {
        code: 'subscription_sharing_unsupported_capability', param: bad ?? 'store', message: 'unsupported',
      };
      return Response.json({ error }, { status: 400 });
    }
    const unanswered = unansweredCalls(body.input);
    if (unanswered.length) {
      const error = { code: 'invalid_request_error', param: 'input', message: `No tool output for ${unanswered[0]}` };
      return Response.json({ error }, { status: 400 });
    }
    const reply = queue.length ? queue.shift()! : answer?.(body) ?? { text: 'ok' };
    return planResponse(reply);
  }) as typeof globalThis.fetch;
  return { fetch, sent, left: () => queue.length };
}

/** a signed-in holder, to see whether a failure dropped the sign-in */
export const signedIn = () => tokenHolder({ token: 'plan-token', details: { kind: 'sso' } });
