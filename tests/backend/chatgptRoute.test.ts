import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The ChatGPT account service on the connector: the plan route's request rules, a conversation kept here and resent,
// documents inline, and each way a call can end (#1739). No network and no account.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { runMemoryConversation } from '../../src/backend/memoryLoop';
import { planConversations } from '../../src/backend/chatgptTalk';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { planServer, type Plan } from './chatgptStandIn';
import { errorText } from '../../src/domain/result';
import { timedOutBody } from './fixtures/transportFailure';

vi.setConfig(processDeadlines('testTimeout'));

const MODELS = { fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' };
const holder = () => tokenHolder({ token: 'plan-token', details: { kind: 'sso' } });
const service = (replies: Plan[], more: Partial<Parameters<typeof openAiService>[0]> = {}) => {
  const server = planServer(replies);
  const key = holder();
  const s = openAiService({
    base: 'https://plan.example.test/v1', key, models: MODELS, fetch: server.fetch, route: 'chatgpt',
    maxRetries: 1, retryMs: 1, ...more,
  });
  return { server, key, s };
};
const posts = (server: ReturnType<typeof planServer>) => server.sent.filter((c) => c.path === '/v1/responses');

describe('the ChatGPT account route', () => {
  it('sends only what the plan route takes, with the bearer token, and reads the completed event', async () => {
    const { server, s } = service([{ text: '{"a": 1}' }]);
    expect(await s.complete({ model: 'thorough', system: 'Be brief.', prompt: 'What is the ratio?' })).toBe('{"a": 1}');
    expect(posts(server)[0]).toMatchObject({
      auth: 'Bearer plan-token',
      body: {
        model: 'plan-large', instructions: 'Be brief.', store: false, stream: true,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'What is the ratio?' }] }],
      },
    });
  });

  it('sends a PDF whole and inline, and never uses the file store', async () => {
    const { server, s } = service([{ text: 'read' }]);
    const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(5_000_000 - 9)]);
    const id = await s.upload({ name: 'Credit Agreement.pdf', bytes });
    await s.complete({ model: 'standard', prompt: 'Summarize.', files: [id] });
    const part = posts(server)[0].body.input[0].content[0];
    expect(part).toMatchObject({ type: 'input_file', filename: 'Credit Agreement.pdf' });
    const sent = Buffer.from(part.file_data.replace('data:application/pdf;base64,', ''), 'base64');
    expect(sent.equals(bytes)).toBe(true);
    expect(server.sent.some((c) => c.path.startsWith('/v1/files'))).toBe(false);
    expect(await s.list()).toEqual([{ id, name: 'Credit Agreement.pdf' }]);
  });

  it('keeps a conversation here and resends all of it every turn, with no stored response named', async () => {
    const { server, s } = service([]);
    const turns = 1000;
    let conversation: string | undefined;
    for (let turn = 1; turn <= turns; turn++) {
      const prompt = `question ${turn}`;
      const reply = await s.converse!({ model: 'standard', system: 'Be brief.', prompt, conversation });
      conversation = reply.conversation;
      expect(reply.text).toBe('ok');
    }
    const last = posts(server).at(-1)!.body;
    expect(last.instructions).toBe('Be brief.');
    expect(last.input).toHaveLength(turns * 2 - 1);
    expect(last.input[0]).toMatchObject({ role: 'user' });
    expect(last.input.at(-1).content[0].text).toBe(`question ${turns}`);
    expect(JSON.stringify(last)).not.toContain('previous_response_id');
  });

  it('resends the first turn\'s instructions on every later turn, as the app sends them only once', async () => {
    const { server, s } = service([]);
    const first = await s.converse!({ model: 'standard', system: 'Reply as JSON.', prompt: 'one' });
    await s.converse!({ model: 'standard', prompt: 'two', conversation: first.conversation });
    expect(posts(server).at(-1)!.body.instructions).toBe('Reply as JSON.');
  });

  it('a released conversation is gone, and releasing one it does not hold does nothing (#2275)', async () => {
    const { s } = service([]);
    const first = await s.converse!({ model: 'standard', prompt: 'one' });
    s.release!('talk_unknown');
    const again = s.converse!({ model: 'standard', prompt: 'two', conversation: first.conversation });
    await expect(again).resolves.toBeTruthy();
    s.release!(first.conversation);
    await expect(s.converse!({ model: 'standard', prompt: 'three', conversation: first.conversation }))
      .rejects.toMatchObject({ code: 'gone' });
  });

  it('says a conversation is gone when this app does not hold it, so the app starts a new one', async () => {
    const { s } = service([]);
    await expect(s.converse!({ model: 'standard', prompt: 'hi', conversation: 'talk_unknown' }))
      .rejects.toMatchObject({ code: 'gone' });
  });

  const tools = [{ name: 'search', description: 'Search.', parameters: { type: 'object' } }];
  const calls = [
    { id: 'call_a', name: 'search', arguments: '{ "q":  "ratio",   "n": 1.0 }' },
    { id: 'call_b', name: 'read', arguments: '{"file":"x"}' },
  ];

  it('declares the tools natively and reads every call the model makes, with its id and arguments', async () => {
    const { server, s } = service([{ calls }]);
    const turn = await s.converse!({ model: 'standard', prompt: 'hi', tools });
    expect(posts(server)[0].body).toMatchObject({
      tools: [{
        type: 'function', name: 'search', description: 'Search.', parameters: { type: 'object' }, strict: false,
      }],
      tool_choice: 'auto', parallel_tool_calls: true, include: ['reasoning.encrypted_content'],
    });
    expect(turn.calls).toEqual([
      { id: 'call_a', name: 'search', args: { q: 'ratio', n: 1 }, raw: calls[0].arguments },
      { id: 'call_b', name: 'read', args: { file: 'x' }, raw: calls[1].arguments },
    ]);
  });

  it('answers each call on the next turn, before the new message, with the arguments as written', async () => {
    const { server, s } = service([{ calls }, { text: 'done' }]);
    const first = await s.converse!({ model: 'standard', prompt: 'hi', tools });
    const results = [{ id: 'call_a', text: 'found it' }];
    await s.converse!({ model: 'standard', prompt: 'next', conversation: first.conversation, tools, results });
    const input = posts(server)[1].body.input;
    expect(input.slice(1, 5)).toEqual([
      { type: 'function_call', call_id: 'call_a', name: 'search', arguments: calls[0].arguments },
      { type: 'function_call_output', call_id: 'call_a', output: 'found it' },
      { type: 'function_call', call_id: 'call_b', name: 'read', arguments: calls[1].arguments },
      { type: 'function_call_output', call_id: 'call_b', output: 'No result.' },
    ]);
    expect(input[5]).toMatchObject({ role: 'user' });
  });

  it('reads calls from the finished items when the completed event carries no output', async () => {
    const { s } = service([{ calls, viaItems: true }]);
    const turn = await s.converse!({ model: 'standard', prompt: 'hi', tools });
    expect(turn.calls?.map((c) => [c.id, c.raw]))
      .toEqual([['call_a', calls[0].arguments], ['call_b', calls[1].arguments]]);
  });

  it('returns the reasoning items with the call results, and leaves an empty result as it is', async () => {
    const { server, s } = service([{ calls, reasoning: true }, { text: 'done' }]);
    const first = await s.converse!({ model: 'standard', prompt: 'hi', tools });
    const results = [{ id: 'call_a', text: '' }];
    await s.converse!({ model: 'standard', prompt: 'next', conversation: first.conversation, tools, results });
    const input = posts(server)[1].body.input;
    expect(input[1]).toMatchObject({ type: 'reasoning', encrypted_content: 'encrypted-thoughts' });
    expect(input[2]).toMatchObject({ type: 'function_call', call_id: 'call_a' });
    expect(input[3]).toEqual({ type: 'function_call_output', call_id: 'call_a', output: '' });
  });

  it('passes a refusal of tools on unchanged, so the app steps down to the reply text', async () => {
    const unsupported = { code: 'unsupported_parameter', param: 'tools', message: 'no' };
    const { s } = service([{ status: 400, error: unsupported }]);
    await expect(s.converse!({ model: 'standard', prompt: 'hi', tools })).rejects.toMatchObject({ status: 400 });
  });

  it('only offers the configured models the signed-in account has', async () => {
    const { s } = service([]);
    expect((await s.models()).default).toBe('plan-mid');
    const missing = service([], { models: { ...MODELS, thorough: 'not-offered' } });
    await expect(missing.s.models()).rejects.toThrow("does not offer the model 'not-offered'");
  });
});

describe('how a call to the ChatGPT account route ends', () => {
  it('tries again when the stream stops before its last event, and never uses the part it got', async () => {
    const { server, s } = service([{ cut: true, partial: 'half an ans' }, { text: 'whole answer' }]);
    expect(await s.complete({ model: 'standard', prompt: 'q' })).toBe('whole answer');
    expect(posts(server)).toHaveLength(2);
    const dropped = service([{ cut: true }, { cut: true }]);
    await expect(dropped.s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('does not resend a reply the service said it cut off or could not finish', async () => {
    const cut = service([{ incomplete: 'max_output_tokens', partial: 'part' }]);
    await expect(cut.s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({ code: 'cutoff' });
    expect(posts(cut.server)).toHaveLength(1);
    const failed = service([{ failed: 'it broke' }]);
    await expect(failed.s.complete({ model: 'standard', prompt: 'q' })).rejects.toThrow('did not finish');
    expect(posts(failed.server)).toHaveLength(1);
  });

  it('reads the answer from the finished items when the completed event has none, else tries again', async () => {
    const items = service([{ itemsOnly: 'from the items' }]);
    expect(await items.s.complete({ model: 'standard', prompt: 'q' })).toBe('from the items');
    const empty = service([{ emptyCompleted: true }, { text: 'second try' }]);
    expect(await empty.s.complete({ model: 'standard', prompt: 'q' })).toBe('second try');
    expect(posts(empty.server)).toHaveLength(2);
  });

  it('hands a reply that failed for being too long to the app\'s recovery, without quoting the service', async () => {
    const { s } = service([{ failed: 'sentinel text', code: 'context_length_exceeded' }]);
    const failure = await s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(failure).toMatchObject({ code: 'toolong' });
    expect(String((failure as Error).message)).not.toMatch(/sentinel/);
  });

  it('words an ordinary refusal in neutral terms and keeps its status, so a too-long request is still told apart', async () => {
    const ordinary = service([{ status: 400, error: { code: 'invalid_request_error', message: 'sentinel service text' } }]);
    const failure = await ordinary.s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(failure).toMatchObject({ status: 400 });
    expect(String((failure as Error).message)).not.toMatch(/sentinel/);
    const long = service([{ status: 413, error: { code: 'request_too_large', message: 'sentinel service text' } }]);
    await expect(long.s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({ code: 'toolong' });
    const tokens = service([{ status: 400, error: { code: 'context_length_exceeded', message: 'sentinel service text' } }]);
    await expect(tokens.s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({ code: 'toolong' });
  });

  it('waits out a usage limit through the app\'s own recovery, keeping the sign-in and naming no vendor', async () => {
    const message = 'Plan usage limit reached. Try again at 08:00 UTC.';
    const { server, key, s } = service([{
      status: 429, error: { code: 'subscription_sharing_usage_limit_exceeded', message },
    }]);
    const failure = await s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(failure).toMatchObject({ code: 'unreachable', reason: 'quota', message, cause: message });
    expect(errorText(failure)).not.toMatch(/openai|chatgpt/i);
    expect(posts(server)).toHaveLength(1);
    expect(key.signedIn()).toBe(true);
  });

  it.each([
    'subscription_sharing_user_not_eligible', 'subscription_sharing_route_not_supported',
    'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context',
  ])('stops on %s without signing out or trying again', async (code) => {
    const { server, key, s } = service([{ status: 403, error: { code, message: 'the vendor says no' } }]);
    const failure = await s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(failure).toMatchObject({ status: 403 });
    expect(String((failure as Error).message)).not.toMatch(/vendor|openai|chatgpt/i);
    expect(posts(server)).toHaveLength(1);
    expect(key.signedIn()).toBe(true);
  });

  it('keeps a streamed route permission refusal when its error body times out', async () => {
    const server = planServer([{ status: 403, detail: 'provider-specific refusal' }]);
    const { key, s } = service([], { fetch: async (url, init) => timedOutBody(await server.fetch(url, init)) });
    const error = await s.complete({ model: 'standard', prompt: 'q' }).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ status: 403, message: expect.stringContaining('this request was refused') });
    expect(error).not.toHaveProperty('code', 'unreachable');
    expect(posts(server)).toHaveLength(1);
    expect(key.signedIn()).toBe(true);
  });

  it('tries again when the plan service is unavailable, and fails an unsupported field by name', async () => {
    const unavailable = { status: 503, error: { code: 'subscription_sharing_usage_unavailable' } };
    const { server, s } = service([unavailable, { text: 'back' }]);
    expect(await s.complete({ model: 'standard', prompt: 'q' })).toBe('back');
    expect(posts(server)).toHaveLength(2);
    const bad = service([{ status: 400, error: { code: 'subscription_sharing_unsupported_capability' } }]);
    await expect(bad.s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({ status: 400 });
  });

  it('tries again when the connection drops in the middle of the stream', async () => {
    const { server, s } = service([{ drop: true }, { text: 'whole answer' }]);
    expect(await s.complete({ model: 'standard', prompt: 'q' })).toBe('whole answer');
    expect(posts(server)).toHaveLength(2);
  });

  it('surfaces a refusal that has only a detail text as a restriction, without signing out or quoting it', async () => {
    const { server, key, s } = service([{ status: 403, detail: 'region blocked for sentinel-vendor-text chatgpt' }]);
    const failure = await s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(failure).toMatchObject({ status: 403 });
    expect(String((failure as Error).message)).not.toMatch(/sentinel|chatgpt|openai/i);
    expect(posts(server)).toHaveLength(1);
    expect(key.signedIn()).toBe(true);
  });

  it('names the field a refused request used, in neutral words, and keeps a credential out of errors', async () => {
    const code = 'subscription_sharing_unsupported_capability';
    const unsupported = { code, param: 'tools', message: 'sentinel-secret-token' };
    const bad = service([{ status: 400, error: unsupported }]);
    const failure = await bad.s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(failure).toMatchObject({ status: 400, param: 'tools' });
    expect(String((failure as Error).message)).not.toMatch(/sentinel/);
    // Decision: No error is thrown away. A failed ending keeps the provider's text; only the token itself is removed.
    const failed = service([{ failed: 'plan-token was refused by chatgpt' }]);
    const ended = await failed.s.complete({ model: 'standard', prompt: 'q' }).catch((e: Error) => e);
    expect(String((ended as Error).message)).toContain('did not finish');
    expect(String((ended as Error).message)).toContain('was refused by chatgpt');
    expect(String((ended as Error).message)).not.toContain('plan-token');
  });

  it('drops a refused token so the account signs in again', async () => {
    const refused = { status: 401, error: { code: 'subscription_sharing_invalid_user' } };
    const { key, s } = service([refused], { maxRetries: 0 });
    const call = s.complete({ model: 'standard', prompt: 'q' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(key.signedIn()).toBe(false);
    key.set('fresh-token', { kind: 'sso' });
    await expect(call).resolves.toBe('ok');
  });

  it('drops a streamed route token refused by 401 even when its error body times out', async () => {
    const server = planServer([{ status: 401, error: { code: 'subscription_sharing_invalid_user' } }]);
    const key = tokenHolder({ token: 'old', waitMs: 0, needed: () => key.set('new') });
    const { s } = service([], { key, fetch: async (url, init) => {
      const reply = await server.fetch(url, init);
      return reply.status === 401 ? timedOutBody(reply) : reply;
    } });
    await expect(s.complete({ model: 'standard', prompt: 'q' })).resolves.toBe('ok');
    expect(posts(server).map(({ auth }) => auth)).toEqual(['Bearer old', 'Bearer new']);
  });
});

it('reports ChatGPT conversation usage including a cut-off', async () => {
  const { s } = service([{ text: 'ok' }, { itemsOnly: 'ok' }, { incomplete: 'max_output_tokens', withUsage: true }]);
  const seen: unknown[] = [];
  const ask = () => s.converse!({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  await ask();
  expect(seen).toHaveLength(1);
  await ask();
  expect(seen).toHaveLength(1);
  await expect(ask()).rejects.toMatchObject({ code: 'cutoff' });
  expect(seen).toEqual([{ input: 5, output: 3 }, { input: 5, output: 3 }]);
});

it('reports the usage carried by a successful conversation answer', async () => {
  const usage = { input: 5, output: 3, cacheRead: 2 };
  const converse = planConversations({
    ask: async () => ({ text: 'ok', tokens: 8, usage }),
    parts: (_files, prompt) => [prompt],
    model: (model) => model,
  });
  const seen: unknown[] = [];
  await converse({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  expect(seen).toEqual([usage]);
});

it('reports the tokens of an ending that carried no answer before the call is made again', async () => {
  const { s } = service([{ emptyCompleted: true, withUsage: true }, { text: 'ok' }]);
  const seen: unknown[] = [];
  await expect(s.complete({ model: 'fast', prompt: 'q' }, (use) => seen.push(use))).resolves.toBe('ok');
  expect(seen).toEqual([{ input: 5, output: 3 }, { input: 5, output: 3 }]);
});

it('reports the cached input of an ending that carried no answer', async () => {
  const { s } = service([{ emptyCompleted: true, withUsage: true, cached: 2 }, { text: 'ok' }]);
  const seen: unknown[] = [];
  await s.complete({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  expect(seen[0]).toEqual({ input: 5, output: 3, cacheRead: 2 });
});

it('reports an ending with no counts as unreported before the call is made again', async () => {
  const { s } = service([{ emptyCompleted: true }, { text: 'ok' }]);
  const seen: unknown[] = [];
  await s.complete({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  expect(seen).toEqual([{ input: 0, output: 0, unreported: 1 }, { input: 5, output: 3 }]);
});

it.each([undefined, 'chatgpt'] as const)('classifies the original code-less length refusal (%s)', async (route) => {
  const message = 'prompt is too long';
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({ error: { message } }, { status: 400 });
  const { s } = service([], { route, fetch });
  // the OpenAI-compatible route keeps the whole body the provider sent as the cause; the account route, its message
  const cause = route === undefined ? JSON.stringify({ error: { message } }) : message;
  await expect(s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({
    code: 'toolong', status: 400, cause,
  });
});

it('keeps the original diagnostic of a streamed length refusal', async () => {
  const { s } = service([{ failed: 'prompt is too long for this model', code: 'context_length_exceeded' }]);
  await expect(s.complete({ model: 'standard', prompt: 'q' })).rejects.toMatchObject({
    code: 'toolong', cause: 'prompt is too long for this model',
  });
});

it('allows parallel memory functions and sends the failed function output without a blank user message', async () => {
  const argumentsText = JSON.stringify({ command: 'view', path: '/memories/missing' });
  const { server, s } = service([
    { calls: [{ id: 'call_memory', name: 'memory', arguments: argumentsText }] },
    { text: 'Final answer.' },
  ]);
  const { result } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service: s, model: 'standard', prompt: 'Look in memory.', tool,
  }));
  expect(result.text).toBe('Final answer.');
  const [first, second] = posts(server).map(({ body }) => body);
  expect(first.parallel_tool_calls).not.toBe(false);
  expect(first).toMatchObject({
    tool_choice: 'auto', tools: [{ type: 'function', name: 'memory', strict: false }],
  });
  expect(second.input.at(-1)).toEqual({
    type: 'function_call_output', call_id: 'call_memory', output: expect.stringMatching(/^Error:.*missing/),
  });
});

it('tells the model when memory arguments were unreadable JSON', async () => {
  const { server, s } = service([
    { calls: [{ id: 'call_memory', name: 'memory', arguments: '{"command":' }] },
    { text: 'Final answer.' },
  ]);
  await withMemoryDirectory([], (tool) => runMemoryConversation({
    service: s, model: 'standard', prompt: 'Look in memory.', tool,
  }));
  expect(posts(server)[1].body.input.at(-1)).toMatchObject({
    type: 'function_call_output', call_id: 'call_memory', output: expect.stringMatching(/^Error:.*JSON object/),
  });
});
