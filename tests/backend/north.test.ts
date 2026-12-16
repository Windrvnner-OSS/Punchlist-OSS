import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The North connector against the stand-in North server (tests/backend/northStandIn.ts), which follows North's
// published API reference. Real North is never reached from here.
import { withEvidenceDocs } from './evidenceDocsKit';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { runMemoryConversation } from '../../src/backend/memoryLoop';
import { northService, latinName } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { northStandIn, jwt, type ChatBody } from './northStandIn';
import { answer, withoutCleanup } from './northKit';
import { expectOk } from '../expectOk';
import { nodeAi } from '../../src/backend/ai';
import { memRepo } from '../adapters/memRepo';
import { Mem } from './reviewKit';
import type { Converter } from '../../src/backend/convert';
import { modelService } from '../../src/backend/model';
import { control } from '../../src/control';
import { commentWorkbook } from './fixtures/commentWorkbook';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

const workbookConverter = (previewWorkbook?: Converter['previewWorkbook']): Converter =>
  Object.assign(async () => '', {
    id: 'stand-in',
    sheets: async () => [{ name: 'Debt & Cash', grid: [['Item', 'Value'], ['Senior', '412.5']] }],
    previewWorkbook,
  });

vi.setConfig(processDeadlines('testTimeout'));

const TIERS = { fast: 'model-fast', standard: 'model-standard', thorough: 'model-thorough' };
const text = (s: string) => new TextEncoder().encode(s);
let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function setUp(o: Parameters<typeof northStandIn>[0] = {}, token = 'good-token') {
  const north = await northStandIn(o); close = north.close;
  const holder = tokenHolder({ waitMs: 2000, token });
  const svc = northService({ address: north.address, token: holder, models: TIERS, sleep: async () => {}, pollMs: 1 });
  return { north, holder, svc };
}

describe('who and which models', () => {
  it('whoami returns the email North sends, unchanged, and every call carries the bearer token', async () => {
    const { north, svc } = await setUp();
    expect(await svc.whoami()).toEqual({ name: 'jdoe@example.com' });
    expect(north.seen[0]).toMatchObject({ method: 'GET', path: '/v1/users/me', auth: 'Bearer good-token' });
  });
  it('models: every page of /v2/models, by name, with the tiers from the control file', async () => {
    const { svc } = await setUp({ pageSize: 1 });
    const m = await svc.models();
    expect(m.models).toEqual([
      { id: 'model-fast', name: 'Model Fast' },
      { id: 'model-standard', name: 'Model Standard' },
      { id: 'model-thorough', name: 'Model Thorough' },
      { id: 'command-a', name: 'Command A' },
    ]);
    expect(m).toMatchObject({ default: TIERS.standard, ...TIERS });
  });
  it('a tier North does not offer is named, so the control file can be put right', async () => {
    const north = await northStandIn(); close = north.close;
    const svc = northService({ address: north.address, token: tokenHolder({ waitMs: 100, token: 'good-token' }), models: { ...TIERS, thorough: 'claude-opus-9' }, sleep: async () => {} });
    await expect(svc.models()).rejects.toThrow(/claude-opus-9 \(the thorough model/);
  });
});

describe('asking', () => {
  it('sends stream false, the model for the tier, the system and user messages and the file ids, with no agent or tools', async () => {
    const { north, svc } = await setUp({ answer: (_b, files) => `{"read": ${JSON.stringify(files.map((f) => f.filename))}}` });
    const id = await svc.upload({ name: 'doc_000000000000000000000001__Facility.pdf', bytes: text('%PDF-1.7') });
    expect(await svc.complete({ model: 'fast', system: 'JSON only', prompt: 'What ratio?', files: [id] })).toBe('{"read": ["doc_000000000000000000000001__Facility.pdf"]}');
    const b = north.chats[0] as ChatBody & Record<string, unknown>;
    expect(b).toEqual({
      stream: false,
      model: 'model-fast',
      max_tokens: 32000,
      messages: [
        { role: 'system', content: 'JSON only' },
        { role: 'user', content: 'What ratio?' },
      ],
      file_ids: [id],
      visibility: 'hidden',
    });
  });
  it('a model named by its own id is sent as it is', async () => {
    const { north, svc } = await setUp();
    await svc.complete({ model: 'command-a', prompt: 'q' }); expect(north.chats[0].model).toBe('command-a');
  });
  it('chat carries a conversation on by its North id; a one-off call names none', async () => {
    const { north, svc } = await setUp();
    const first = await svc.chat({ model: 'standard', prompt: 'hello' });
    const next = await svc.chat({ model: 'standard', prompt: 'and then?', conversation: first.conversation });
    expect(next.conversation).toBe(first.conversation);
    expect(north.chats[0].conversation).toBeUndefined(); expect(north.chats[1].conversation).toEqual({ id: first.conversation });
  });
  it('converse: the first turn starts a conversation with its system message, later turns send only what is new, and the size comes back', async () => {
    const { north, svc } = await setUp();
    const first = await svc.converse!({ model: 'standard', system: 'Rules', prompt: 'hello' });
    const next = await svc.converse!({ model: 'standard', system: 'Rules', prompt: 'and then?', conversation: first.conversation });
    expect(next.conversation).toBe(first.conversation); expect(first.tokens).toBe(14);
    expect(north.chats.map((c) => c.messages)).toEqual([[{ role: 'system', content: 'Rules' }, { role: 'user', content: 'hello' }], [{ role: 'user', content: 'and then?' }]]);
  });
  it('converse: a conversation North no longer has is "gone", so the app can start another; a missing file is not', async () => {
    const { svc } = await setUp();
    await expect(svc.converse!({ model: 'standard', prompt: 'q', conversation: 'conv_lost' })).rejects.toMatchObject({ code: 'gone' });
    const r = await svc.converse!({ model: 'standard', prompt: 'q' });
    await expect(svc.converse!({ model: 'standard', prompt: 'q', files: ['file_missing'], conversation: r.conversation })).rejects.not.toMatchObject({ code: 'gone' });
  });
  it('converse with tools: the tools go as functions with a tool required, the calls come back with their arguments, and their results go back as tool messages', async () => {
    const replies: ({ calls: { name: string; arguments: string }[] } | string)[] = [{ calls: [{ name: 'search', arguments: '{"query":"lock-up","what":"documents"}' }] }, 'done'];
    const { north, svc } = await setUp({ answer: () => replies.shift()! });
    const tools = [{ name: 'search', description: 'Search the documents.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }];
    const first = await svc.converse!({ model: 'standard', system: 'Rules', prompt: 'What is the lock-up?', tools });
    expect(north.chats[0].tools).toEqual([{ type: 'function', function: tools[0] }]); expect((north.chats[0] as { tool_choice?: string }).tool_choice).toBe('REQUIRED');
    expect(first.calls).toEqual([{ id: 'call_1_0', name: 'search', args: { query: 'lock-up', what: 'documents' } }]); expect(first.text).toBe('');
    const next = await svc.converse!({ model: 'standard', prompt: 'Turn 2.', tools, results: [{ id: 'call_1_0', text: 'Found on p. 3.' }], conversation: first.conversation });
    expect(north.chats[1].messages).toEqual([{ role: 'tool', tool_call_id: 'call_1_0', content: 'Found on p. 3.' }, { role: 'user', content: 'Turn 2.' }]); expect(next.text).toBe('done'); expect(next.calls).toBeUndefined();
  });
  it('a call with cut-off arguments is marked unreadable; one with none has no arguments', async () => {
    const replies = [
      { calls: [{ name: 'search', arguments: '{"query":' }] },
      { calls: [{ name: 'brief', arguments: '' }] },
    ];
    const { svc } = await setUp({ answer: () => replies.shift()! });
    const tools = [{ name: 'search', description: 'Search.', parameters: { type: 'object' } }];
    const cut = await svc.converse!({ model: 'standard', prompt: 'q', tools });
    expect(cut.calls).toEqual([{ id: 'call_1_0', name: 'search', args: {}, unreadable: '{"query":' }]);
    const none = await svc.converse!({ model: 'standard', prompt: 'q', tools });
    expect(none.calls).toEqual([{ id: 'call_2_0', name: 'brief', args: {} }]);
  });
  it('reports a native tool result 503 as unreachable after three attempts at the connector boundary', async () => {
    const { north, svc } = await setUp({
      toolResultStatus: 503,
      answer: () => ({ calls: [{ name: 'search', arguments: '{}' }] }),
    });
    const tools = [{ name: 'search', description: 'Search.', parameters: { type: 'object' } }];
    const first = await svc.converse!({ model: 'standard', prompt: 'q', tools });
    await expect(svc.converse!({
      model: 'standard', prompt: 'turn 2', tools, conversation: first.conversation,
      results: [{ id: first.calls![0].id, text: 'found' }],
    })).rejects.toMatchObject({ status: 503, code: 'unreachable' });
    expect(north.seen.filter(({ path }) => path === '/v1/chat')).toHaveLength(4);
  });
  it('North\'s own tools go with the function tools, and the ones its agents use can be listed', async () => {
    const north = await northStandIn({ answer: () => 'ok' }); close = north.close;
    const svc = northService({ address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS, sleep: async () => {}, pollMs: 1, hostedTools: ['file_reader'] });
    await svc.converse!({ model: 'standard', prompt: 'q', tools: [{ name: 'search', description: 'Search.', parameters: { type: 'object' } }] }); await svc.complete({ model: 'standard', prompt: 'one-off' });
    expect(north.chats[0].tools).toEqual([{ type: 'function', function: { name: 'search', description: 'Search.', parameters: { type: 'object' } } }, { type: 'north_tool', north_tool: { name: 'file_reader' } }]);
    expect(north.chats[1].tools).toBeUndefined();                                                                                             // a one-off call names no tools, so North's default ones read its files
    expect(await svc.agentTools()).toEqual(['file_reader', 'late_tool', 'web_search']);   // late_tool is on the third page of agents
  });

  /** North's stand-in refuses role:tool results (unless `toolResultStatus` is 0). It reads files on a call with tools
   * only through its file tool. */
  async function agentOnNorth(mode: 'inline' | 'native', hostedTools: string[], toolResultStatus = 500) {
    const said = (b: ChatBody) => String([...(b.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '');
    const read = (files: { bytes: Uint8Array }[]) => files.map((f) => new TextDecoder().decode(f.bytes)).join(' ');
    let got = '';                                                                                    // what the model read: the conversation keeps its files, so it is read on the turn they come with
    const toolContents = (b: ChatBody) =>
      (b.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
    const readTurn = (b: ChatBody) => [said(b), ...toolContents(b)]
      .some((text) => text.includes('You searched documents for “ratio”'));
    const answer = () => ({ text: [[{ sentence: `Read: ${got || 'nothing'}`, absent: true }]], sources: [] });
    const reply = (b: ChatBody, files: { bytes: Uint8Array }[]) => {
      got ||= read(files);
      return readTurn(b) ? answer() : { tool: 'search', what: 'documents', query: 'ratio' };
    };
    const north = await northStandIn({ toolResultStatus, fileTool: 'file_reader', answer: (b, files) => {
      if (!(b.messages ?? []).some((m) => m.role === 'system' && String(m.content).includes('You work in turns')) && !b.conversation) return '{"text": "", "sources": []}';   // the search helper
      const r = reply(b, files); if (!b.tools) return JSON.stringify(r);
      const { tool, ...args } = r as Record<string, unknown>; return { calls: [{ name: typeof tool === 'string' ? tool : 'answer', arguments: JSON.stringify(args) }] };
    } }); close = north.close;
    const svc = northService({ address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS, sleep: async () => {}, pollMs: 1, hostedTools });
    const clock = () => '2026-11-15T09:00:00.000Z'; const DOC = { docId: 'doc_1', hash: 'h', name: 'Credit Agreement.pdf', folder: 'vdr', rel: 'Credit Agreement.pdf', size: 1, pages: 3 };
    const ai = nodeAi({
      service: svc,
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => [DOC],
        wanted: async () => [{ docId: 'doc_1', name: DOC.name, read: () => text('The lock-up ratio is 1.25x.') }],
      }),
      keeper: new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock }),
      repo: memRepo(clock),
      clock,
      toolCalls: mode,
    });
    const r = await ai.answer({ dealId: 'd1', message: 'What is the lock-up ratio?', history: [], model: 'standard', attachments: [{ doc: DOC.name, docId: 'doc_1' }] });
    const named = (m: { role?: string; content?: unknown }) =>
      m.role === 'system' && String(m.content).includes('call one or more tools');
    return { north, r, turns: north.chats.filter((b) => b.conversation || (b.messages ?? []).some(named)) };
  }
  it.each(['inline', 'native'] as const)('reads the attachment in %s tool mode', async (mode) => {
    const { north, r, turns } = await agentOnNorth(mode, ['file_reader']);
    expect(r).toMatchObject({ ok: true, value: { text: 'Read: The lock-up ratio is 1.25x. [^absent]' } });
    for (const turn of mode === 'inline' ? turns : turns.slice(0, -1)) {
      if (mode === 'inline') expect(turn.tools).toBeUndefined();
      else expect(turn.tools).toContainEqual({ type: 'north_tool', north_tool: { name: 'file_reader' } });
    }
    const calls = north.seen.filter(({ path }) => path === '/v1/chat');
    expect(calls).toHaveLength(north.chats.length + (mode === 'native' ? 1 : 0));
    if (mode !== 'native') return;
    const sent = calls.map(({ body }) => JSON.parse(body!) as ChatBody);
    const firstResult = sent.findIndex((body) => body.messages?.some(({ role }) => role === 'tool'));
    expect(firstResult).toBeGreaterThan(0);
    // North refused the tool message: the next turn is a new conversation that asks for the reply text
    const next = sent[firstResult + 1];
    expect(next.conversation).toBeUndefined();
    expect(next.tools).toBeUndefined();
    expect(JSON.stringify(next.messages)).toContain('You searched documents for “ratio”');
  });
  it.each([[403, 'failed', 1], [503, 'unreachable', 3]] as const)(
    'ends a native tool result with %i as %s after %i request(s), without changing tool mode',
    async (status, kind, attempts) => {
      const { north, r } = await agentOnNorth('native', ['file_reader'], status);
      expect(r).toMatchObject({ ok: false, error: { kind } });
      expect(north.seen.filter(({ path }) => path === '/v1/chat')).toHaveLength(north.chats.length + attempts);
    },
  );
  it('without North\'s file tool named, a call with tools does not read the attached file: what the setting is for', async () => {
    const { r } = await agentOnNorth('native', [], 0); expect(r.ok && r.value.text).toBe('Read: nothing [^absent]');
  });
  it('a request that stalls past the timeout counts as unreachable, so a check carries on later', async () => {
    const stalled = (async (_u: unknown, i?: RequestInit) => new Promise<Response>((_, no) => i?.signal?.addEventListener('abort', () => no(i.signal!.reason)))) as typeof fetch;
    const svc = northService({ address: 'https://north.example.com', token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS, fetch: stalled, sleep: async () => {}, timeoutMs: 20 });
    await expect(svc.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
  });
  it('a cut-off or unfinished reply is a failure, not an answer', async () => {
    const replies = [{ text: '{"cut', finish: 'MAX_TOKENS' }, { finish: 'TIMEOUT' }];
    const { svc } = await setUp({ answer: () => replies.shift()! });
    await expect(svc.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(/cut off/);
    await expect(svc.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(/TIMEOUT/);
  });
  it('asks for no more than the model allows: the control file\'s limits, or a model\'s own max_tokens and context_length from /v2/models', async () => {
    const replies = [{ text: '{"cut', finish: 'MAX_TOKENS' }];
    const { north, svc } = await setUp({ answer: () => replies.shift() ?? 'ok' });
    // nothing listed yet: the control file's
    expect([svc.outputLimit!('fast'), svc.inputLimit!('fast')]).toEqual([32000, 180000]);
    await expect(svc.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'cutoff' });
    await svc.models();
    expect([svc.outputLimit!('command-a'), svc.inputLimit!('command-a')]).toEqual([4000, 124000]);   // its context less room for the reply
    // a model that lists no limits
    expect([svc.outputLimit!('fast'), svc.inputLimit!('fast')]).toEqual([32000, 180000]);
    await svc.complete({ model: 'command-a', prompt: 'q' });
    expect((north.chats.at(-1) as Record<string, unknown>).max_tokens).toBe(4000);
    // a request refused as too long says so, whatever North calls it
    north.faults.push({ path: '/v1/chat', status: 400, code: 'INVALID_REQUEST', message: 'The prompt is too long for this model: 190000 tokens > 128000 maximum context length.' });
    await expect(svc.complete({ model: 'command-a', prompt: 'q' })).rejects.toMatchObject({ code: 'toolong' });
  });
});

describe('failures', () => {
  it('retries a dropped inference once before a BAD_MODEL response fails it with its code and message', async () => {
    const { north, svc } = await setUp();
    north.faults.push({ path: '/v1/chat', drop: true }, { path: '/v1/chat', status: 400, code: 'BAD_MODEL' });
    await expect(svc.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({
      status: 400, northCode: 'BAD_MODEL', message: expect.stringContaining('400 BAD_MODEL: A fault the test asked for'),
    });
    const calls = north.seen.filter(({ path }) => path === '/v1/chat');
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toBe(calls[0].body);
  });
  it('a read that dropped, or a connection that could not be made, is tried again a couple of times before it counts as unreachable (decisions: Retries)', async () => {
    const north = await northStandIn(); close = north.close; const waits: number[] = [];
    const svc = northService({ address: north.address, token: tokenHolder({ waitMs: 100, token: 'good-token' }), models: TIERS, sleep: async (ms) => { waits.push(ms); } });
    north.faults.push({ path: '/v1/users/me', drop: true }, { path: '/v1/users/me', drop: true });
    expect((await svc.whoami()).name).toBeTruthy();
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(1500);
    expect(waits[0]).toBeLessThanOrEqual(2000);
    expect(waits[1]).toBeGreaterThanOrEqual(3000);
    expect(waits[1]).toBeLessThanOrEqual(4000);
    let n = 0; const refused = (async () => { n++; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as unknown as typeof fetch;
    const off = northService({ address: 'https://north.example.com', token: tokenHolder({ waitMs: 100, token: 'good-token' }), models: TIERS, fetch: refused, sleep: async () => {} });
    await expect(off.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' }); expect(n).toBe(3);   // never sent, so a chat is tried again too
  });
  it('retries a model-list read if the response body disconnects after headers', async () => {
    const { north, svc } = await setUp();
    north.faults.push({ path: '/v2/models', dropBody: true });
    expect(await svc.models()).toMatchObject({ default: TIERS.standard });
    expect(north.seen.filter(({ path }) => path === '/v2/models')).toHaveLength(3);
  });
  it('busy (429, 503) is waited out as North asks, then tried again', async () => {
    const north = await northStandIn(); close = north.close; const waits: number[] = [];
    const svc = northService({ address: north.address, token: tokenHolder({ waitMs: 100, token: 'good-token' }), models: TIERS, sleep: async (ms) => { waits.push(ms); } });
    north.faults.push({ path: '/v1/chat', status: 429, retryAfter: 7 }, { path: '/v1/chat', status: 503 });
    expect(await svc.complete({ model: 'fast', prompt: 'q' })).toBe('ok');
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBe(7000);
    expect(waits[1]).toBeGreaterThanOrEqual(3000);
    expect(waits[1]).toBeLessThanOrEqual(4000);
  });
  it('busy for too long counts as unreachable, so the check carries on later', async () => {
    const { north, svc } = await setUp();
    for (const status of [429, 503, 429, 503]) north.faults.push({ path: '/v1/chat', status });
    await expect(svc.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(north.seen.filter((s) => s.path === '/v1/chat')).toHaveLength(3);   // one try and two retries (#1110)
  });
  it('an expired token pauses the call; after a new sign-in it carries on', async () => {
    const live = jwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    const { north, holder, svc } = await setUp({ tokens: [live] }, 'stale-token');
    const answer = svc.complete({ model: 'fast', prompt: 'q' });
    await new Promise((r) => setTimeout(r, 50)); expect(holder.signedIn()).toBe(false);
    holder.set(live);
    expect(await answer).toBe('ok');
    // the second call is the answer, the third the cleanup of its one-off conversation, sent after the answer
    await vi.waitFor(() => expect(north.seen).toHaveLength(3));
    expect(north.seen.map((s) => s.auth)).toEqual(['Bearer stale-token', `Bearer ${live}`, `Bearer ${live}`]);
  });
  it('nobody signing in for too long fails as unreachable, and nothing is sent without a token', async () => {
    const north = await northStandIn(); close = north.close;
    const svc = northService({ address: north.address, token: tokenHolder({ waitMs: 30 }), models: TIERS });
    await expect(svc.whoami()).rejects.toMatchObject({ code: 'unreachable' }); expect(north.seen).toHaveLength(0);
  });
});

function workbookStore(convert: Converter) {
  const files = new Map<string, { filename: string; bytes: Uint8Array; type: string }>();
  const chats: ChatBody[] = [];
  const { fast, standard, thorough } = control.models;
  const models = [fast, standard, thorough].map((name) => ({ name }));
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route === '/api/v2/models') return Response.json({ data: models });
    if (route === '/api/v1/files' && init?.method === 'GET') {
      return Response.json({ data: [...files].map(([id, { filename }]) => ({ id, filename })) });
    }
    if (route.startsWith('/api/v1/files/') && init?.method === 'GET') {
      const id = route.split('/').at(-1)!;
      const file = files.get(id);
      return file
        ? Response.json({ id, filename: file.filename, status: 'processed' })
        : Response.json({ message: 'File not found' }, { status: 404 });
    }
    if (route === '/api/v1/chat') {
      chats.push(JSON.parse(String(init?.body)));
      return Response.json({
        conversation_id: 'conv_1', finish_reason: 'COMPLETE',
        messages: [{ role: 'assistant', content: '{"text":"Reviewed the workbook.","sources":[]}' }],
      });
    }
    expect([init?.method, route]).toEqual(['POST', '/api/v1/files']);
    const file = (await new Request(url, init).formData()).get('file') as File;
    const id = `file_${files.size + 1}`;
    files.set(id, { filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()), type: file.type });
    return Response.json({ id, status: 'processed' });
  });
  const { service } = modelService({
    service: 'north', address: 'https://north.example.test',
    token: tokenHolder({ token: 'test-token' }), convert, fetch: withoutCleanup(fetch),
  });
  return { service, files, chats, fetch };
}
describe('the file store', () => {
  it.each([
    ['Model.xlsx', () => commentWorkbook(1, 2)],
    ['Model.xlsm', () => commentWorkbook(1, 2)],
    ['Model.xls', () => new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])],
    ['Model.ods', () => new Uint8Array([0x50, 0x4b, 0x03, 0x04])],
    ['Model.csv', () => text('a,b\r\n1,"line 1\r\nline 2"\r\n')],
  ])('uploads %s under its original name with its original bytes', async (name, fixture) => {
    const convert = workbookConverter();
    const { service, files } = workbookStore(convert);
    const bytes = fixture();
    const id = await service.upload({ name, bytes });
    const uploaded = files.get(id);
    expect(uploaded?.filename).toBe(name);
    expect(uploaded?.bytes).toEqual(bytes);
    expect(uploaded?.type).not.toBe('text/plain');
  });

  it('uploads a 2,000-row, 40-column workbook with every byte', async () => {
    const grid = Array.from({ length: 2000 }, (_, row) => Array.from({ length: 40 }, (_, col) => `r${row}c${col}`));
    const bytes = modelWorkbookFixture([{ name: 'Debt', grid }]);
    const { service, files } = workbookStore(workbookConverter());
    const id = await service.upload({ name: 'Model.xlsx', bytes });
    expect(files.get(id)?.bytes).toEqual(bytes);
  });

  it.each(['Model.xlsb', 'Model.XLSB'])('converts %s to XLSX before uploading', async (name) => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff]);
    const xlsx = commentWorkbook(1, 2);
    const previewWorkbook = vi.fn(async (file: string) => {
      expect(basename(file)).toBe(name);
      expect(new Uint8Array(readFileSync(file))).toEqual(bytes);
      return xlsx;
    });
    const convert = workbookConverter(previewWorkbook);
    const { service, files } = workbookStore(convert);
    const id = await service.upload({ name, bytes });
    expect(previewWorkbook).toHaveBeenCalledTimes(1);
    expect(existsSync(previewWorkbook.mock.calls[0][0])).toBe(false);
    expect(files.get(id)).toMatchObject({ filename: 'Model.xlsx', bytes: xlsx });
  });

  it('refuses an XLSB upload without a workbook preview converter', async () => {
    const convert = workbookConverter();
    const { service, fetch } = workbookStore(convert);
    await expect(service.upload({ name: 'Model.xlsb', bytes: text('XLSB') })).rejects.toThrow('Model.xlsb');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stores an XLSB conversion separately from a same-named XLSX', async () => {
    const xlsx = commentWorkbook(1, 2);
    const convert = workbookConverter(async () => xlsx);
    const { service, files } = workbookStore(convert);
    const keeper = new StoreKeeper(service, new Mem(), { recheckMs: 0 });
    const xlsbId = 'doc_000000000000000000000001';
    const xlsxId = 'doc_000000000000000000000002';
    await keeper.ensure([
      { docId: xlsbId, name: 'a.xlsb', read: () => text('XLSB') },
      { docId: xlsxId, name: 'a.xlsx', read: () => xlsx },
    ]);
    expect([...files.values()].map(({ filename }) => filename).sort()).toEqual([
      `${xlsbId}__a.xlsx`,
      `${xlsxId}__a.xlsx`,
    ]);
  });

  it('sends a room workbook to North chat by its uploaded file ID', async () => {
    const convert = workbookConverter();
    const { service, files, chats } = workbookStore(convert);
    const bytes = commentWorkbook(1, 2);
    const name = 'Model.xlsx';
    const docId = 'doc_000000000000000000000001';
    const record = { docId, name, hash: 'h', folder: 'vdr', rel: name, size: bytes.length };
    const clock = () => '2026-11-15T09:00:00.000Z';
    const ai = nodeAi({
      service,
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments',
        records: () => [record],
        wanted: async () => [{ docId, name, read: () => bytes }],
      }),
      keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0, clock }),
      repo: memRepo(clock), clock, toolCalls: 'inline',
    });
    const result = await ai.answer({
      dealId: 'd1', message: 'Review the workbook.', history: [], model: 'standard',
      attachments: [{ doc: name, docId }],
    });
    expectOk(result);
    expect(files.size).toBe(1);
    const [[id, uploaded]] = [...files];
    expect(uploaded).toMatchObject({ filename: `${docId}__Model.xlsx`, bytes });
    expect(chats.map(({ file_ids }) => file_ids)).toContainEqual([id]);
  });

  it('upload waits until North has processed the file, so it can be read at once', async () => {
    const { north, svc } = await setUp({ processAfter: 3 });
    const name = 'doc_000000000000000000000002__Model.pdf';
    const bytes = new Uint8Array([...text('%PDF-1.7'), 0xff, 0x00]);
    const id = await svc.upload({ name, bytes });
    expect(north.files.get(id)).toMatchObject({ filename: name, bytes });
    expect(north.seen.filter((s) => s.path === `/v1/files/${id}`)).toHaveLength(3);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [id] })).resolves.toBe('ok');
  });
  it('a file North cannot read is a rejection of that file, not an unreachable service (#1661)', async () => {
    const { svc } = await setUp({ failFile: /Broken/ });
    const file = { name: 'doc_000000000000000000000003__Broken.pdf', bytes: text('x') };
    const failure = await svc.upload(file).catch((e) => e);
    expect(failure).toMatchObject({ code: 'rejected' });
  });
  it('a file North cannot read fails the upload and is taken out of the store', async () => {
    const { north, svc } = await setUp({ failFile: /Broken/ });
    await expect(svc.upload({ name: 'doc_000000000000000000000003__Broken.pdf', bytes: text('x') })).rejects.toThrow(/could not read .*Broken.pdf: The file could not be parsed/);
    expect(north.files.size).toBe(0);
  });
  it('names outside the Latin alphabet are spelled in it, keeping the document id at the front', async () => {
    expect(latinName('doc_000000000000000000000004__Société Lucérne – 契約.pdf')).toBe('doc_000000000000000000000004__Société Lucérne – __.pdf');
    const { north, svc } = await setUp();
    await svc.upload({ name: 'doc_000000000000000000000004__Société – 契約.pdf', bytes: text('%PDF') });
    expect([...north.files.values()][0].filename).toBe('doc_000000000000000000000004__Société – __.pdf');
  });
  it('list reads every page; remove takes a file out, and one already gone is not an error', async () => {
    const { svc } = await setUp({ pageSize: 2 });
    const ids: string[] = []; for (let i = 0; i < 5; i++) ids.push(await svc.upload({ name: `f${i}.txt`, bytes: text('t') }));
    expect((await svc.list()).map((f) => f.id)).toEqual(ids);
    await svc.remove(ids[0]); await svc.remove(ids[0]);
    expect(await svc.list()).toHaveLength(4);
  });
  it('the store keeper runs on it unchanged: documents go up once and are named in calls by file id', async () => {
    const { north, svc } = await setUp();
    const mem = new Map<string, string>(); const local = { read: (k: string) => mem.get(k) ?? null, write: (k: string, v: string) => { mem.set(k, v); } };
    const keeper = new StoreKeeper(svc, local as never, { limit: 10 });
    const doc = { docId: 'doc_000000000000000000000005', name: 'Credit Agreement.pdf', read: () => text('%PDF') };
    const a = await keeper.ensure([doc]); const b = await keeper.ensure([doc]);
    expect(a).toEqual(b); expect(north.files.size).toBe(1);
  });
});

it('reports North usage including a cut-off', async () => {
  const usage = { tokens: { input_tokens: 12, output_tokens: 2 } };
  const replies = [{ usage }, {}, { usage, finish_reason: 'MAX_TOKENS' }];
  const svc = northService({
    address: 'https://north.example.test', token: tokenHolder({ token: 'test' }), models: TIERS,
    fetch: async (_url, init) => init?.method === 'DELETE'
      ? Response.json({}) : Response.json({ conversation_id: 'conv', ...replies.shift() }),
  });
  const seen: unknown[] = [];
  const input = { model: 'fast', prompt: 'q' };
  await svc.complete(input, (use) => seen.push(use));
  expect(seen).toHaveLength(1);
  await svc.converse!(input, (use) => seen.push(use));
  expect(seen).toHaveLength(1);
  await expect(svc.converse!(input, (use) => seen.push(use))).rejects.toMatchObject({ code: 'cutoff' });
  expect(seen).toEqual([{ input: 12, output: 2 }, { input: 12, output: 2 }]);
});

it('lets North answer without a memory call and sends errors in the tool message', async () => {
  const chatBodies: (ChatBody & { tool_choice?: string })[] = [];
  const calls = [{
    tool_call_id: 'call_memory',
    function: { name: 'memory', arguments: '{"command":"view","path":"/memories/missing"}' },
  }];
  const service = northService({
    address: 'https://north.example.test', token: tokenHolder({ token: 'test' }), models: TIERS,
    fetch: async (_url, init) => {
      chatBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        conversation_id: 'conv',
        messages: [chatBodies.length === 1 ? { tool_calls: calls } : { content: 'Final answer.' }],
      });
    },
  });
  const { result } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Look in memory.', tool,
  }));
  expect(result.text).toBe('Final answer.');
  expect(chatBodies[0]).not.toHaveProperty('tool_choice');
  expect(chatBodies[0].tools).toEqual([{
    type: 'function',
    function: {
      name: 'memory', description: expect.any(String), parameters: expect.objectContaining({ type: 'object' }),
    },
  }]);
  expect(chatBodies[1].messages).toEqual([{
    role: 'tool', tool_call_id: 'call_memory', content: expect.stringMatching(/^Error:.*missing/),
  }]);
});

describe('North structured replies', () => {
  const schema = { type: 'object', properties: { note: { type: 'string' } } };
  const format = { type: 'json_object', json_schema: schema };
  const tools = [{ name: 'search', description: 'Search documents.', parameters: { type: 'object' } }];

  function setup() {
    const chats: unknown[] = [];
    const svc = northService({
      address: 'https://north.example',
      token: tokenHolder({ waitMs: 100, token: 'good-token' }),
      models: TIERS,
      fetch: withoutCleanup(async (_url, init) => {
        chats.push(JSON.parse(String(init?.body)));
        return answer();
      }),
    });
    return { chats, svc };
  }

  it('sends the original reply schema on a one-off chat without strict tools', async () => {
    const { chats, svc } = setup();
    await svc.complete({ model: 'fast', prompt: 'q', schema });
    expect(chats[0]).toHaveProperty('response_format', format);
    expect(chats[0]).not.toHaveProperty('strict_tools');
  });

  it('sends a reply schema and strict tools on a conversation turn', async () => {
    const { chats, svc } = setup();
    await svc.converse!({ model: 'fast', prompt: 'q', tools, schema });
    expect(chats[0]).toMatchObject({ response_format: format, strict_tools: true });
  });

  it('sends strict tools without a response format when only tools are supplied', async () => {
    const { chats, svc } = setup();
    await svc.converse!({ model: 'fast', prompt: 'q', tools });
    expect(chats[0]).toHaveProperty('strict_tools', true);
    expect(chats[0]).not.toHaveProperty('response_format');
  });
});
