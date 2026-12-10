// @vitest-environment node
// The Claude model service, on a stand-in for the Anthropic API: what it sends, what it reads back, and how it fails.
// No network and no key; the real API is tried by the live tests (tests/e2e/live.test.ts).
import { describe, it, expect, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { SERVICE } from '../../src/control';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { StoreKeeper, fromStoreName } from '../../src/backend/storeKeeper';
import type { Converter } from '../../src/backend/convert';
import { tokenHolder } from '../../src/backend/signInToken';
import { commentWorkbook } from './fixtures/commentWorkbook';
import { zipOf } from './fixtures/zipOf';
import { fakeApi } from './claudeStandIn';
import { agentReply, answerOn, AGENT_ANSWER, HYBRID_RESULT, SEARCH_RESULT } from './connectorAgentKit';
import { retryDroppedRequest } from '../../src/backend/requestRetry';
import { DROP_PHASES, dropReply } from './fixtures/transportFailure';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const svc = (api: ReturnType<typeof fakeApi>, more: Partial<Parameters<typeof claudeService>[0]> = {}) =>
  claudeService({ key: 'test', models: claudeTiers, fetch: api.fetch, maxRetries: 0, ...more });
const text = (s: string) => new TextEncoder().encode(s);
const PDF = text('%PDF-1.7 a page');

describe('the models on offer', () => {
  it('sends each tier to its own model, and the standard one is preselected', async () => {
    const api = fakeApi();
    const service = svc(api, { models: claudeTiers });
    const { fast, standard, thorough } = claudeTiers;
    const listing = await service.models();
    expect(listing.models).toEqual([fast, standard, thorough].map((id) => ({ id, name: id })));
    expect(listing.default).toBe(standard);
    for (const model of ['fast', 'standard', 'thorough', thorough]) {
      await service.complete({ model, prompt: 'q' });
    }
    expect(api.sent.map((request) => request.model)).toEqual([fast, standard, thorough, thorough]);
    expect(service.use.byModel).toEqual({ [fast]: 1, [standard]: 1, [thorough]: 2 });
  });

  it('routes custom IDs unchanged and lists a shared tier ID only once', async () => {
    const api = fakeApi();
    const shared = 'custom-shared-id';
    const thorough = 'custom-thorough-id';
    const service = svc(api, { models: { fast: shared, standard: shared, thorough } });
    const explicit = 'custom-explicit-id';
    await service.complete({ model: explicit, prompt: 'q' });
    await service.complete({ model: 'standard', prompt: 'q' });
    expect(api.sent.map((request) => request.model)).toEqual([explicit, shared]);
    expect((await service.models()).models).toEqual([shared, thorough].map((id) => ({ id, name: id })));
  });

  it('whoami names the person given, and fails without one so the PC user is used', async () => {
    await expect(svc(fakeApi(), { who: 'adoe' }).whoami()).resolves.toEqual({ name: 'adoe' });
    await expect(svc(fakeApi()).whoami()).rejects.toThrow(`${SERVICE} does not say who is signed in`);
  });
});

describe('signing in with an API key', () => {
  it('waits for a key, sends it, and after a refused key waits for the next one', async () => {
    const keys: (string | null)[] = []; const inner = fakeApi();
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const k = new Request(url, init).headers.get('authorization')?.replace(/^Bearer /, '') ?? null; keys.push(k);   // this SDK sends the key as a bearer token
      if (k === 'bad-key') return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401, headers: { 'content-type': 'application/json' } });
      return inner.fetch(url, init);
    }) as typeof globalThis.fetch;
    const holder = tokenHolder({ waitMs: 2000 });
    const service = claudeService({ key: holder, models: claudeTiers, fetch, maxRetries: 0 });
    const answer = service.complete({ model: 'fast', prompt: 'q' });
    holder.set('bad-key'); for (let i = 0; i < 100 && holder.signedIn(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(holder.signedIn()).toBe(false);
    holder.set('good-key');
    expect(await answer).toBe('ok'); expect(keys).toEqual(['bad-key', 'good-key']);
  });
});

describe('asking', () => {
  it('sends the files by their store ids, titled by name, before the question, and returns the text', async () => {
    const api = fakeApi([{ text: '{"answer": 1}' }]); const s = svc(api);
    const id = await s.upload({ name: 'doc_000000000000000000000001__Facility.pdf', bytes: PDF });
    expect(await s.complete({ model: 'fast', system: 'JSON only', prompt: 'What ratio?', files: [id] })).toBe('{"answer": 1}');
    expect(api.sent[0]).toMatchObject({ system: 'JSON only', messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: id }, title: 'doc_000000000000000000000001__Facility.pdf' }, { type: 'text', text: 'What ratio?' }] }] });
    expect(s.use).toMatchObject({ calls: 1, input: 10, output: 2 });
  });
  it('a service that cannot be reached fails as "unreachable"; an error from the API fails that call only', async () => {
    const api = fakeApi([{ down: true }, { status: 400 }]); const s = svc(api);
    await expect(s.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    const e = await s.complete({ model: 'fast', prompt: 'q' }).catch((x) => x); expect(e.message).toMatch(/400/); expect(e.code).toBeUndefined();
  });
  it('a timeout, a rate limit, an overload or a server error left after the retries fails as "unreachable", so the checks wait and try again', async () => {
    const err = (type: string) => ({ type: 'error', error: { type, message: 'busy' } });
    const api = fakeApi([{ status: 429, body: err('rate_limit_error') }, { status: 529, body: err('overloaded_error') }, { status: 500, body: err('api_error') }, { status: 408, body: err('timeout_error') }, { status: 404, body: err('not_found_error') }]); const s = svc(api);
    for (const n of [429, 529, 500, 408]) { const e = await s.complete({ model: 'fast', prompt: 'q' }).catch((x) => x); expect(e.code).toBe('unreachable'); expect(e.message).toMatch(String(n)); }
    const e = await s.complete({ model: 'fast', prompt: 'q' }).catch((x) => x); expect(e.message).toMatch(/404/); expect(e.code).toBeUndefined();
  });
  it('a declined reply is a failure, not an answer', async () => {
    const s = svc(fakeApi([{ stop: 'refusal' }, { stop: 'refusal' }]));
    await expect(s.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(/declined/);
    await expect(s.converse!({ model: 'fast', prompt: 'q' })).rejects.toThrow(/declined/);
  });
  it.each(['max_tokens', 'model_context_window_exceeded'])('preserves prose cut off by %s', async (stop) => {
    const partial = 'Payment is due after';
    const s = svc(fakeApi([{ stop, text: partial }, { stop: 'end_turn', text: partial }]));
    const input = { model: 'fast', prompt: 'When is payment due?' };
    await expect(s.complete(input)).rejects.toMatchObject({ code: 'cutoff', text: partial, message: /cut off/ });
    await expect(s.complete(input)).resolves.toBe(partial);
  });
  it('marks a reply cut off at the length limit, in a single call and a conversation alike, and a request refused as too long', async () => {
    const tooBig = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } } };
    const api = fakeApi([{ stop: 'max_tokens', text: '{"cut' }, { stop: 'max_tokens', text: '{"cut' }, tooBig]); const s = svc(api);
    await expect(s.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'cutoff' });
    await expect(s.converse!({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'cutoff' });
    await expect(s.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'toolong', status: 400 });
    // the control file's limits.outputTokens
    expect(api.sent.map((b) => b.max_tokens)).toEqual([32000, 32000, 32000]);
    expect([s.outputLimit!('fast'), s.inputLimit!('fast')]).toEqual([32000, 180000]);
  });
  it('stops at its call limit before sending', async () => {
    const api = fakeApi(); const s = svc(api, { maxCalls: 1 });
    await s.complete({ model: 'fast', prompt: 'q' }); await expect(s.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(/limit of 1/);
    expect(api.sent).toHaveLength(1);
  });
});

describe('the file store', () => {
  const sheets = Object.assign(async () => '', { id: 'stand-in', sheets: async () => [{ name: 'Debt', grid: [['Item', 'Value'], ['Senior', '412.5']] }] }) as unknown as Converter;
  it('a PDF goes in as it is, a spreadsheet as text through the converter, other text as it is', async () => {
    const api = fakeApi(); const s = svc(api, { convert: sheets });
    const a = await s.upload({ name: 'a.pdf', bytes: PDF });
    const b = await s.upload({ name: 'Model.xlsx', bytes: zipOf({}) });
    const c = await s.upload({ name: 'notes.csv', bytes: text('x,y') });
    expect(api.files.get(a)).toMatchObject({ type: 'application/pdf', text: '%PDF-1.7 a page' });
    expect(api.files.get(b)).toMatchObject({ type: 'text/plain', text: 'Sheet "Debt"\nItem\tValue\nSenior\t412.5' });
    expect(api.files.get(c)).toMatchObject({ type: 'text/plain', text: 'x,y' });
  });
  it('appends all 2,000 cell comments after the unchanged grid', async () => {
    const api = fakeApi();
    const s = svc(api, { convert: sheets });
    const id = await s.upload({ name: 'Model.xlsm', bytes: commentWorkbook(1_000, 1_000) });
    const uploaded = api.files.get(id)?.text;
    expect(uploaded?.split('\n\nComments\n')[0]).toBe('Sheet "Debt"\nItem\tValue\nSenior\t412.5');
    expect(uploaded?.match(/Legacy\d+/g)).toEqual(Array.from({ length: 1_000 }, (_, index) => `Legacy${index + 1}`));
    expect(uploaded?.match(/Threadmarker\d+/g)).toEqual(
      Array.from({ length: 1_000 }, (_, index) => `Threadmarker${index + 1}`),
    );
    expect(uploaded).toContain('Debt & Cash!B502 by Thread author on 2026-01-01T12:00:00Z: Threadmarker1000');
    expect(uploaded).not.toContain('[Threaded comment]');
  });

  it('refuses the upload when the workbook comment read fails', async () => {
    const api = fakeApi();
    const s = svc(api, { convert: sheets });
    await expect(s.upload({ name: 'Model.xlsx', bytes: text('Broken zip') })).rejects.toThrow(/zip/);
    expect(api.files.size).toBe(0);
  });

  it('a file Claude cannot read is refused before anything is uploaded', async () => {
    const api = fakeApi(); const s = svc(api);
    await expect(s.upload({ name: 'Model.xlsx', bytes: new Uint8Array([0x50, 0x4b, 3, 4]) })).rejects.toThrow(/no converter/);
    await expect(s.upload({ name: 'photo.bin', bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x9f]) })).rejects.toThrow(/cannot read/);
    expect(api.files.size).toBe(0);
  });
  it('lists everything in the store, and removing a file twice is not an error', async () => {
    const api = fakeApi(); const s = svc(api);
    const id = await s.upload({ name: 'a.txt', bytes: text('a') }); api.files.set('file_other', { name: 'theirs.pdf', type: 'application/pdf', text: '' });
    expect(await s.list()).toEqual([{ id, name: 'a.txt' }, { id: 'file_other', name: 'theirs.pdf' }]);
    await s.remove(id); await s.remove(id); expect(s.use.uploaded).toEqual([]); expect(api.files.has(id)).toBe(false);
  });
  it('the store keeper runs on it: names keep the document id, so the keeper recognizes its own files', async () => {
    const api = fakeApi(); const s = svc(api); const mem = new Map<string, string>();
    const local = { list: () => [...mem.keys()], size: () => -1, read: (n: string) => mem.get(n) ?? null, append: () => {}, write: (n: string, t: string) => { mem.set(n, t); } };
    const keeper = new StoreKeeper(s, local, { limit: 1, recheckMs: 0 });
    const doc = (n: number) => ({ docId: `doc_${String(n).padStart(24, '0')}`, name: `Folder/Doc ${n}.pdf`, read: () => PDF });
    await keeper.ensure([doc(1)]); await keeper.ensure([doc(2)]);                    // room for one: the first is taken out
    expect((await s.list()).map((f) => fromStoreName(f.name)?.docId)).toEqual([doc(2).docId]);
  });
});

describe('the Claude chat agent', () => {
  function agentApi(noTools = false) {
    return fakeApi({ noTools, answer: (seen) => {
      const reply = agentReply(seen);
      if (!reply.call) return { text: reply.text };
      const { name, args } = reply.call;
      return { tool: { id: `toolu_${name}`, name, input: args } };
    } });
  }

  it.each(['inline', 'hybrid', 'native'] as const)(
    'answers in %s mode by reading the attached PDF after a tool search',
    async (mode) => {
      const api = agentApi();
      const answer = await answerOn(svc(api), mode);
      expect(answer.ok && answer.value.text).toBe(AGENT_ANSWER);

      const turns = api.sent.filter((body) =>
        typeof body.system === 'string' && body.system.includes('You work in turns'));
      expect(turns).toHaveLength(2);
      expect(turns.every((body) => Boolean(body.tools) === (mode !== 'inline'))).toBe(true);
      const messages = turns[1].messages as Anthropic.MessageParam[];
      const followUp = messages.at(-1);
      expect(followUp?.role).toBe('user');
      if (mode === 'native') {
        expect(followUp?.content[0]).toMatchObject({
          type: 'tool_result', tool_use_id: 'toolu_search', content: expect.stringContaining(SEARCH_RESULT),
        });
      } else {
        expect(followUp?.content).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining(SEARCH_RESULT) }),
        ]));
      }
      if (mode === 'hybrid') {
        expect(followUp?.content[0]).toEqual({
          type: 'tool_result', tool_use_id: 'toolu_search', content: HYBRID_RESULT,
        });
      }
      if (mode === 'inline') {
        expect(followUp?.content).not.toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'tool_result' }),
        ]));
      }
    },
  );

  it('steps down to the JSON block when the model refuses tools', async () => {
    const api = agentApi(true);
    const answer = await answerOn(svc(api), 'native');
    expect(answer.ok && answer.value.text).toBe(AGENT_ANSWER);
    expect(api.sent.some((body) => body.tools)).toBe(true);
    expect(api.sent.at(-1)?.tools).toBeUndefined();
  });

  it('the stand-in rejects a missing tool result even when a later user message supplies it', async () => {
    const api = fakeApi();
    const messages = [
      { role: 'user', content: 'Find the ratio.' },
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'toolu_first', name: 'search', input: { query: 'ratio' } },
        { type: 'tool_use', id: 'toolu_second', name: 'search', input: { query: 'lock-up' } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_first', content: '1.25x' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_second', content: '1.25x' }] },
    ];
    const response = await api.fetch('https://claude.example/v1/messages', {
      method: 'POST', body: JSON.stringify({ messages }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { type: 'invalid_request_error', message: expect.stringContaining('toolu_second') },
    });
  });
});

describe('conversations', () => {
  it.each(['max_tokens', 'model_context_window_exceeded'])('does not keep a turn cut off by %s', async (stop) => {
    const partial = 'Payment is due after';
    const api = fakeApi([{ text: 'ok' }, { stop, text: partial }, { stop: 'end_turn', text: partial }]);
    const s = svc(api);
    const first = await s.converse!({ model: 'fast', prompt: 'first' });
    const input = { model: 'fast', conversation: first.conversation };
    await expect(s.converse!({ ...input, prompt: 'interrupted' })).rejects.toMatchObject({
      code: 'cutoff', text: partial, message: /cut off/,
    });
    await expect(s.converse!({ ...input, prompt: 'follow-up' })).resolves.toMatchObject({ text: partial });
    expect(api.sent[2].messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'follow-up' }] },
    ]);
  });

  it('keeps each conversation and resends it with prompt caching on; its size counts what was read from the cache', async () => {
    const api = fakeApi([{ text: 'one' }, { text: 'two' }]); const s = svc(api);
    const a = await s.converse!({ model: 'standard', system: 'Rules', prompt: 'first' });
    const b = await s.converse!({ model: 'standard', system: 'ignored later', prompt: 'second', conversation: a.conversation });
    expect([a.text, b.text, b.conversation]).toEqual(['one', 'two', a.conversation]);
    expect(api.sent[1]).toMatchObject({ system: 'Rules', cache_control: { type: 'ephemeral' } });
    expect((api.sent[1].messages as { role: string; content: unknown }[]).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((api.sent[1].messages as { content: unknown }[])[1].content).toEqual([{ type: 'text', text: 'one' }]);
    expect(b.tokens).toBe(12);
  });
  it('a conversation it does not have (after a restart) is "gone"; a failed turn is not kept', async () => {
    const api = fakeApi([{ status: 400 }, { text: 'ok' }]); const s = svc(api);
    await expect(s.converse!({ model: 'fast', prompt: 'q', conversation: 'talk_lost' })).rejects.toMatchObject({ code: 'gone' });
    await expect(s.converse!({ model: 'fast', prompt: 'q' })).rejects.toThrow();
    const r = await s.converse!({ model: 'fast', prompt: 'again' });
    expect((api.sent[1].messages as unknown[]).length).toBe(1); expect(r.text).toBe('ok');
  });
  it('with tools, the model must call one; the call comes back with its arguments, and the next turn answers it first, as a tool result', async () => {
    const api = fakeApi([{ tool: { id: 'toolu_1', name: 'search', input: { query: 'lock-up' } } }, { tool: { id: 'toolu_2', name: 'answer', input: { text: 'It is 1.25x.' } } }, { text: 'fine' }]); const s = svc(api);
    const tools = [{ name: 'search', description: 'Search.', parameters: { type: 'object', properties: { query: { type: 'string' } } } }];
    const a = await s.converse!({ model: 'standard', system: 'Rules', prompt: 'q', tools });
    expect(api.sent[0]).toMatchObject({ tools: [{ name: 'search', description: 'Search.', input_schema: tools[0].parameters }], tool_choice: { type: 'any' } });
    expect(a.calls).toEqual([{ id: 'toolu_1', name: 'search', args: { query: 'lock-up' } }]);
    const b = await s.converse!({ model: 'standard', prompt: 'turn 2', tools, results: [{ id: 'toolu_1', text: 'Found on p. 3.' }], conversation: a.conversation });
    const sent = api.sent[1].messages as { role: string; content: { type: string; tool_use_id?: string; content?: string }[] }[];
    expect(sent[1].content).toEqual([{ type: 'tool_use', id: 'toolu_1', name: 'search', input: { query: 'lock-up' } }]); expect(sent[2].content[0]).toEqual({ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Found on p. 3.' });
    await s.converse!({ model: 'standard', prompt: 'next question', conversation: b.conversation });                                   // a call left unanswered is answered as not run, as the API requires
    expect((api.sent[2].messages as { content: { type: string; tool_use_id?: string }[] }[])[4].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_2' }); expect(api.sent[2].tools).toBeUndefined();
  });
});

describe('request retries', () => {
  const question = { model: 'fast', prompt: 'What ratio?' };
  const dropped = (code: string) => new TypeError('fetch failed', { cause: { code } });

  it.each(DROP_PHASES)('retries a Messages POST when the reply drops %s', async (phase) => {
    const api = fakeApi();
    let posts = 0;
    const service = svc(api, {
      maxRetries: 1,
      fetch: async (url, init) => {
        const reply = await api.fetch(url, init);
        return ++posts === 1 ? dropReply(phase, reply) : reply;
      },
    });
    await expect(service.complete(question)).resolves.toBe('ok');
    expect(posts).toBe(2);
  });

  it('reports a dropped inference reply as unreachable with no retries configured', async () => {
    const api = fakeApi();
    let posts = 0;
    const service = svc(api, {
      fetch: async (url, init) => {
        posts++;
        return dropReply('in the body', await api.fetch(url, init));
      },
    });
    await expect(service.complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(posts).toBe(1);
  });

  it('does not retry a GET that throws TimeoutError before its deadline signal fires', async () => {
    let gets = 0;
    let aborted: boolean | undefined;
    const service = svc(fakeApi(), {
      maxRetries: 2,
      fetch: async (_url, init) => {
        gets++;
        aborted = init?.signal?.aborted;
        throw new DOMException('Timed out', 'TimeoutError');
      },
    });
    await expect(service.list()).rejects.toMatchObject({ code: 'unreachable' });
    expect(gets).toBe(1);
    expect(aborted).toBe(false);
  });

  it('excludes a GET TimeoutError in the shared dropped-request guard', () => {
    expect(retryDroppedRequest(new DOMException('Timed out', 'TimeoutError'), 'GET')).toBe(false);
  });

  it.each([
    new DOMException('Timed out', 'TimeoutError'),
    new DOMException('Aborted', 'AbortError'),
    Object.assign(new Error('Headers timed out'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
  ])('excludes wrapped %s from retryable GET and inference failures', (error) => {
    const wrapped = new TypeError('fetch failed', { cause: new Error('request failed', { cause: error }) });
    expect(retryDroppedRequest(wrapped, 'GET')).toBe(false);
    expect(retryDroppedRequest(wrapped, 'POST', true)).toBe(false);
  });

  it('retries connections that failed before sending the request', async () => {
    const api = fakeApi();
    let attempts = 0;
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      fetch: async (url, init) => {
        if (++attempts <= 2) throw dropped('ECONNREFUSED');
        return api.fetch(url, init);
      },
    });
    await expect(service.complete(question)).resolves.toBe('ok');
    expect(attempts).toBe(3);
  });

  it('counts a stalled request as unreachable within one deadline', async () => {
    let posts = 0;
    let signal: AbortSignal | null | undefined;
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      timeoutMs: 35,
      fetch: (_url, init) => {
        posts++;
        signal = init?.signal;
        return new Promise(() => {});
      },
    });
    await expect(service.complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(posts).toBe(1);
    expect(signal?.aborted).toBe(true);
  });

  it('counts a stalled response body as unreachable after one POST', async () => {
    let posts = 0;
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      timeoutMs: 35,
      fetch: async (_url, init) => {
        posts++;
        const signal = init?.signal;
        const body = new ReadableStream({
          start(controller) {
            signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        });
        return new Response(body, { headers: { 'content-type': 'application/json' } });
      },
    });
    await expect(service.complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(posts).toBe(1);
  });

  it.each(DROP_PHASES)('does not create a second PDF when the upload reply drops %s', async (phase) => {
    const api = fakeApi();
    let posts = 0;
    const service = svc(api, {
      maxRetries: 2,
      fetch: async (url, init) => {
        if (url === 'data:,') return new Response(); // the SDK checks its multipart implementation
        posts++;
        return dropReply(phase, await api.fetch(url, init));
      },
    });
    await expect(service.upload({ name: 'a.pdf', bytes: PDF })).rejects.toMatchObject({ code: 'unreachable' });
    expect(posts).toBe(1);
    expect(api.files.size).toBe(1);
  });

  it.each(DROP_PHASES)('retries list and delete when the response drops %s', async (phase) => {
    const api = fakeApi();
    const file = { name: 'a.pdf', bytes: PDF };
    const id = await svc(api).upload(file);
    const methods: string[] = [];
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      fetch: async (url, init) => {
        const method = init?.method ?? 'GET';
        const first = !methods.includes(method);
        methods.push(method);
        const reply = await api.fetch(url, init);
        return first ? dropReply(phase, reply) : reply;
      },
    });
    await expect(service.list()).resolves.toEqual([{ id, name: file.name }]);
    await service.remove(id);
    expect(api.files.size).toBe(0);
    expect(methods).toEqual(['GET', 'GET', 'DELETE', 'DELETE']);
  });

  it.each(['stalled', 'timed out'])('stops after one attempt when a list reply body has %s', async (failure) => {
    let attempts = 0;
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      timeoutMs: 35,
      fetch: async () => {
        attempts++;
        const body = new ReadableStream({
          start(controller) {
            if (failure === 'timed out') {
              controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_BODY_TIMEOUT' } }));
            }
          },
        });
        return new Response(body, { headers: { 'content-type': 'application/json' } });
      },
    });
    await expect(service.list()).rejects.toMatchObject({ code: 'unreachable' });
    expect(attempts).toBe(1);
  });

  it.each([408, 429, 500, 529])('still retries an explicit %i HTTP response', async (status) => {
    const api = fakeApi();
    let attempts = 0;
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      fetch: async (url, init) => {
        if (++attempts === 1) return new Response(null, { status, headers: { 'retry-after-ms': '1' } });
        return api.fetch(url, init);
      },
    });
    await expect(service.complete(question)).resolves.toBe('ok');
    expect(attempts).toBe(2);
  });

  it('retries a busy service twice by default, then reports it unreachable (#1110)', async () => {
    let attempts = 0;
    const service = claudeService({
      key: 'test',
      models: claudeTiers,
      fetch: async () => {
        attempts++;
        return new Response(null, { status: 429, headers: { 'retry-after-ms': '1' } });
      },
    });
    await expect(service.complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(attempts).toBe(3);
  });
});

it.each(['complete', 'converse'] as const)('reports Claude usage for %s, including a cut-off', async (method) => {
  const usage = { cache_read_input_tokens: 3, cache_creation_input_tokens: 4 };
  const s = svc(fakeApi([{ usage }, { usage: null }, { usage, stop: 'max_tokens' }]));
  const seen: unknown[] = [];
  const ask = () => s[method]!({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  await ask();
  expect(seen).toHaveLength(1);
  await ask();
  expect(seen).toHaveLength(1);
  await expect(ask()).rejects.toMatchObject({ code: 'cutoff' });
  const expected = { input: 17, output: 2, cacheRead: 3, cacheWrite: 4 };
  expect(seen).toEqual([expected, expected]);
});

const methods = ['complete', 'converse'] as const;
it.each(methods)('does not report a Claude usage block without its output count (%s)', async (method) => {
  const s = svc(fakeApi([{ usage: { output_tokens: undefined } }]));
  const seen: unknown[] = [];
  await s[method]!({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  expect(seen).toEqual([]);
});
