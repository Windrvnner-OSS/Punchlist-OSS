import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { noted } from '../../src/ports/errorNotes';

// An OpenAI-compatible server in memory, for the connector's tests (tests/backend/openai.test.ts) and the AI check on
// a stand-in (tests/e2e/ai-check.test.ts). No network and no key.

/** a scripted reply: an error status, a dropped connection, a cut-off or filtered finish, a refusal, text, or a tool call */
export type Reply = {
  withoutUsage?: boolean;
  inputOnlyUsage?: boolean;
  knownUsage?: boolean;
  status?: number;
  error?: { message: string; code?: string };
  finish?: 'length' | 'content_filter';
  text?: string;
  refusal?: string;
  down?: boolean;
  call?: { name: string; args: Record<string, unknown> };
  /** the server compacted the conversation on this reply: its output carries a compaction item */
  compacts?: boolean;
};
/** what a reply is chosen from: the whole conversation as text (system, user turns and tool results), its files' text, whether tools were offered */
const responseTokens = (reply: Reply, input: number) => {
  if (reply.withoutUsage) return undefined;
  if (reply.inputOnlyUsage) return { input_tokens: 20 };
  return { input_tokens: reply.knownUsage ? 20 : input, output_tokens: 10, input_tokens_details: { cached_tokens: 4 } };
};
const chatTokens = (reply: Reply, input: number) => {
  if (reply.withoutUsage) return undefined;
  if (reply.inputOnlyUsage) return { prompt_tokens: 20 };
  const prompt_tokens = reply.knownUsage ? 20 : input;
  return { prompt_tokens, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 4 } };
};

export type Seen = { system: string; said: string; files: string; tools: boolean };
type Item = Record<string, any>;

/**
 * An OpenAI-compatible server in memory, as far as the connector uses it: a file store that pages (purpose kept), the
 * Responses API with stored responses (previous_response_id, GET by id) and chat completions. Like the real ones, it
 * refuses a turn that leaves a tool call of the turn before unanswered, and an unknown previous response.
 */
interface FakeOptions {
  replies?: Reply[];
  answer?: (s: Seen) => Reply;
  page?: number;
  noTools?: boolean;
  noStore?: boolean;
  inputTokens?: number;
  /** a missing previous response is refused with a bare 404 that names nothing (the reference gives no HTTP shape) */
  bareMissing?: boolean;
}

const modelList = () => ({
  object: 'list',
  data: ['model-fast', 'model-standard', 'model-thorough'].map((id) => ({ id, object: 'model' })),
});

/** the text a message's file parts carry: uploaded files by id (`stored`) and inline base64 PDFs */
function attachedText(content: unknown, stored: (id: string) => string) {
  if (!Array.isArray(content)) return '';
  const uploaded = content.flatMap((part) => {
    const id = part.file_id ?? part.file?.file_id;
    return id ? [id] : [];
  });
  const prefix = 'data:application/pdf;base64,';
  const inline = content.flatMap((part) => {
    if (part.type !== 'input_file' || typeof part.file_data !== 'string') return [];
    if (!part.file_data.startsWith(prefix)) return [];
    return [Buffer.from(part.file_data.slice(prefix.length), 'base64').toString()];
  });
  return [...uploaded.map(stored), ...inline].join(' ');
}

/** a chat completion answering `reply`, with the tokens the stand-in reports for `promptTokens` of input */
function chatCompletion(id: string, reply: Reply, toolCalls: Item[] | undefined, promptTokens: number) {
  const message = {
    role: 'assistant', content: reply.call ? null : reply.text ?? 'ok', refusal: reply.refusal ?? null,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  };
  const finish = reply.finish ?? (reply.call ? 'tool_calls' : 'stop');
  return { id, choices: [{ index: 0, message, finish_reason: finish }], usage: chatTokens(reply, promptTokens) };
}

export function fakeServer(o: FakeOptions = {}) {
  const files = new Map<string, { name: string; type: string; purpose: string; text: string }>();
  const responses = new Map<string, { history: Item[]; calls: string[] }>();
  const sent: { path: string; body: Item }[] = []; const keys: string[] = []; const gets: string[] = []; let n = 0;
  const page = o.page ?? 2;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const bad = (message: string, param: string | null = null) => json({ error: { message, type: 'invalid_request_error', param, code: null } }, 400);
  const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('') : '');
  const fileIds = (c: unknown): string[] => (Array.isArray(c) ? c.flatMap((p) => (p.file_id ? [p.file_id] : p.file?.file_id ? [p.file.file_id] : [])) : []);
  const fileText = (content: unknown) => attachedText(content, (id) => files.get(id)?.text ?? '');
  const pick = (s: Seen): Reply => o.answer?.(s) ?? o.replies?.shift() ?? {};
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = new Request(url, init); const u = new URL(req.url); const p = u.pathname; keys.push(req.headers.get('authorization') ?? '');
    if (p === '/v1/responses' && req.method === 'POST') {
      const b = await req.json(); if (o.replies?.[0]?.down) { o.replies.shift(); throw new TypeError('fetch failed'); }
      sent.push({ path: p, body: b });
      const prev = b.previous_response_id ? responses.get(b.previous_response_id) : { history: [], calls: [] };
      if (!prev && o.bareMissing) return json({ error: { message: 'Not found' } }, 404);
      if (!prev) return bad(`Previous response with id '${b.previous_response_id}' not found.`, 'previous_response_id');
      const answered = (b.input as Item[]).filter((i) => i.type === 'function_call_output').map((i) => i.call_id);
      const open = prev.calls.find((id) => !answered.includes(id)); if (open) return bad(`No tool output found for function call ${open}.`, 'input');
      if (b.tools && o.noTools) return bad('This model does not support tools.', 'tools');
      if (b.tools?.some((t: Item) => t.strict !== false)) return bad('strict function schemas need additionalProperties: false', 'tools');
      const history = [...prev.history, ...b.input];
      const system = [b.instructions ?? '', ...history.filter((i) => i.role === 'system').map((i) => textOf(i.content))].join('\n');
      const said = history.map((i) => (i.role === 'user' ? textOf(i.content) : i.type === 'function_call_output' ? i.output : '')).filter(Boolean).join('\n');
      const attachedText = history.map((item) => fileText(item.content)).filter(Boolean).join(' ');
      const r = pick({ system, said, files: attachedText, tools: !!b.tools });
      if (r.status) return json({ error: r.error ?? { message: 'no' } }, r.status);
      const id = `resp_${++n}`; const call = r.call ? { type: 'function_call', call_id: `call_${++n}`, name: r.call.name, arguments: JSON.stringify(r.call.args) } : null;
      const compaction = r.compacts ? [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' }] : [];
      const content = r.refusal
        ? [{ type: 'refusal', refusal: r.refusal }]
        : [{ type: 'output_text', text: r.text ?? 'ok' }];
      const output = call ? [call] : [...compaction, { type: 'message', role: 'assistant', content }];
      if (b.store) responses.set(id, { history: [...history, ...output], calls: call ? [call.call_id] : [] });
      const reason = r.finish === 'length' ? 'max_output_tokens' : 'content_filter';
      return json({
        id, object: 'response', status: r.finish ? 'incomplete' : 'completed',
        incomplete_details: r.finish ? { reason } : null, output,
        usage: responseTokens(r, o.inputTokens ?? Math.round(JSON.stringify(history).length / 4)),
      });
    }
    const got = /^\/v1\/responses\/(.+)$/.exec(p);
    if (got) { gets.push(got[1]); const r = responses.get(decodeURIComponent(got[1])); return r ? json({ id: got[1], output: r.history.filter((i) => i.type === 'function_call' || i.type === 'message').slice(-1) }) : json({ error: { message: 'No response found' } }, 404); }
    if (p === '/v1/chat/completions') {
      const b = await req.json(); if (o.replies?.[0]?.down) { o.replies.shift(); throw new TypeError('fetch failed'); }
      sent.push({ path: p, body: b });
      const m = b.messages as Item[];
      for (const [i, x] of m.entries()) for (const c of x.tool_calls ?? []) if (!m.slice(i + 1).some((y) => y.role === 'tool' && y.tool_call_id === c.id)) return bad(`An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. Missing: ${c.id}`, 'messages');
      if (b.tools && o.noTools) return bad('This model does not support tools.', 'tools');
      const said = m.map((x) => (x.role === 'user' || x.role === 'tool' ? textOf(x.content) : '')).filter(Boolean).join('\n');
      const r = pick({ system: m.filter((x) => x.role === 'system').map((x) => textOf(x.content)).join('\n'), said, files: m.flatMap((x) => fileIds(x.content)).map((id) => files.get(id)?.text ?? '').join(' '), tools: !!b.tools });
      if (r.status) return json({ error: r.error ?? { message: 'no' } }, r.status);
      const tool_calls = r.call ? [{ id: `call_${++n}`, type: 'function', function: { name: r.call.name, arguments: JSON.stringify(r.call.args) } }] : undefined;
      return json(chatCompletion(`c${++n}`, r, tool_calls, o.inputTokens ?? Math.round(JSON.stringify(m).length / 4)));
    }
    if (p === '/v1/models' && req.method === 'GET') {
      return json(modelList());
    }
    if (o.noStore && p.startsWith('/v1/files')) return json({ error: { message: 'Not Found' } }, 404);
    if (p === '/v1/files' && req.method === 'POST') { const f = await req.formData(); const file = f.get('file') as File; const id = `file-${++n}`; files.set(id, { name: file.name, type: file.type, purpose: String(f.get('purpose')), text: await file.text() }); return json({ id, object: 'file', filename: file.name, purpose: String(f.get('purpose')) }); }
    if (p === '/v1/files') {
      // like OpenAI, it lists every purpose unless asked for one; a server that ignores `purpose` is what the connector's own filter is for
      const all = [...files.keys()]; const after = u.searchParams.get('after'); const from = after ? all.indexOf(after) + 1 : 0;
      const data = all.slice(from, from + page).map((id) => ({ id, object: 'file', filename: files.get(id)!.name, purpose: files.get(id)!.purpose }));
      return json({ object: 'list', data, has_more: from + page < all.length });
    }
    const del = /^\/v1\/files\/(.+)$/.exec(p);
    if (del && req.method === 'DELETE') return files.delete(decodeURIComponent(del[1])) ? json({ id: del[1], deleted: true }) : json({ error: { message: 'No such file' } }, 404);
    return json({ error: { message: p } }, 404);
  }) as typeof globalThis.fetch;
  return { fetch, files, responses, sent, keys, gets };
}

interface OpenAiFault {
  path: string;
  status?: number;
  code?: string;
  retryAfter?: string;
  retryAfterMs?: string;
  drop?: boolean;
}

interface HttpAttempt {
  path: string;
  method?: string;
  authorization?: string;
  apiKey?: string;
  at: number;
  body?: string;
}

/** Real loopback transport for the same protocol fake used by connector tests. */
export async function openAiStandIn(options: Parameters<typeof fakeServer>[0] & {
  azure?: boolean;
  tokens?: string[];
}) {
  const fake = fakeServer(options);
  const tokens = new Set(options.tokens ?? ['good-token']);
  const seen: HttpAttempt[] = [];
  const faults: OpenAiFault[] = [];

  function error(res: ServerResponse, { status = 500, code, retryAfter, retryAfterMs }: Omit<OpenAiFault, 'path'>) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (retryAfter !== undefined) headers['retry-after'] = retryAfter;
    if (retryAfterMs !== undefined) headers['retry-after-ms'] = retryAfterMs;
    const type = status === 401 ? 'authentication_error' : 'invalid_request_error';
    const message = code === 'context_length_exceeded' ? 'The context length was exceeded.' : `Test error ${status}`;
    res.writeHead(status, headers);
    res.end(JSON.stringify({ error: { type, code: code ?? null, param: null, message } }));
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const { authorization } = req.headers;
    const apiKey = req.headers['api-key'];
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const raw = Buffer.concat(parts);
    const chat = /\/(responses|chat\/completions)$/.test(url.pathname);
    seen.push({
      path: url.pathname, method: req.method, authorization, at: Date.now(),
      apiKey: typeof apiKey === 'string' ? apiKey : undefined,
      ...(chat ? { body: raw.toString() } : {}),
    });
    const key = options.azure ? apiKey : /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    if (typeof key !== 'string' || !tokens.has(key)) return error(res, { status: 401, code: 'invalid_api_key' });
    const faultAt = faults.findIndex((fault) => fault.path === url.pathname);
    if (faultAt >= 0) {
      const fault = faults.splice(faultAt, 1)[0];
      if (fault.drop) return req.socket.destroy();
      return error(res, fault);
    }
    if (options.azure) {
      if (!url.pathname.startsWith('/openai/v1/')) return error(res, { status: 404, code: 'not_found' });
      url.pathname = url.pathname.slice('/openai'.length);
    }
    const body = raw.length ? new Uint8Array(raw) : undefined;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    const reply = await fake.fetch(url, { method: req.method, headers, body });
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  }

  const server = createServer((req, res) => {
    void dispatch(req, res).catch((error) => {
      noted(error, 'a stand-in request');
      res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  return { ...fake, seen, faults, tokens, address, close };
}
