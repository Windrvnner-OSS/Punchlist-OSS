// @vitest-environment node
// A chat's earlier messages and the provider's own compaction on the Claude routes: the request shapes follow
// https://platform.claude.com/docs/en/build-with-claude/compaction-threshold and the Bedrock compaction page.
import { describe, it, expect } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { billedTokens, compactionFields, heldTokens, seededMessages } from '../../src/backend/claudeCompaction';
import { tokenHolder } from '../../src/backend/signInToken';
import { claudeTiers } from '../fixtures/claudeTiers';
import { fakeApi } from './claudeStandIn';

/** the model list of an API whose models all take the compaction edit */
const takingCompaction = Object.values(claudeTiers).map((id) => ({
  id, capabilities: { context_management: { supported: true, compact_20260112: { supported: true } } },
}));
const modelList = () => ({
  data: takingCompaction.map((model) => ({ type: 'model', created_at: '2026-01-01T00:00:00Z', ...model })),
  has_more: false, first_id: takingCompaction[0].id, last_id: takingCompaction[0].id,
});

const earlier = [
  { role: 'me' as const, text: 'What is the lock-up?' },
  { role: 'ai' as const, text: 'It is 1.25x.' },
];

describe('seededMessages', () => {
  it('turns the earlier chat into alternating messages, with the model’s replies fenced as data', () => {
    const messages = seededMessages(earlier);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0].content).toBe('What is the lock-up?');
    expect(String(messages[1].content)).toMatch(/^BEGIN DOCUMENT TEXT \S+\nIt is 1\.25x\.\nEND DOCUMENT TEXT \S+$/);
  });

  it('sends at most 1,999 earlier messages, so the new question makes 2,000 (the Bedrock message limit)', () => {
    const chat = Array.from({ length: 1_500 }, (_, i) => [
      { role: 'me' as const, text: `Question ${i}?` }, { role: 'ai' as const, text: `Answer ${i}.` },
    ]).flat();
    const messages = seededMessages(chat);
    expect(messages.length).toBeLessThanOrEqual(1_999);
    expect(messages.at(-1)?.role).toBe('assistant');
    expect(messages.at(-1)!.content as string).toContain('Answer 1499.');
    expect(messages[0].role).toBe('user');
  });

  it('merges two messages of the person in a row and keeps a chat that starts with the model’s reply', () => {
    const messages = seededMessages([
      { role: 'ai', text: 'Hello' },
      { role: 'me', text: 'one' },
      { role: 'me', text: 'two' },
    ]);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[2].content).toBe('one\n\ntwo');
  });
});

describe('compactionFields', () => {
  it('asks for compaction at the app’s own threshold, and never below the 50,000 tokens the API allows', () => {
    expect(compactionFields(125_000).context_management.edits[0]).toEqual({
      type: 'compact_20260112', trigger: { type: 'input_tokens', value: 125_000 },
    });
    expect(compactionFields(20_000).context_management.edits[0].trigger.value).toBe(50_000);
    expect(compactionFields(125_000).betas).toEqual(['compact-2026-01-12']);
  });
});

describe('billedTokens', () => {
  it('sums every iteration, the compaction among them, since the top-level counts leave it out', () => {
    const usage = {
      input_tokens: 23_000, output_tokens: 1_000,
      iterations: [
        { type: 'compaction', input_tokens: 180_000, output_tokens: 3_500 },
        { type: 'message', input_tokens: 23_000, output_tokens: 1_000 },
      ],
    };
    expect(billedTokens(usage as never)).toEqual({ input: 203_000, output: 4_500, cacheRead: 0, cacheWrite: 0 });
    expect(billedTokens({ input_tokens: 5, output_tokens: 2 } as never).input).toBe(5);
  });
});

describe('a new chat conversation on the Claude API', () => {
  const run = async (input: object) => {
    const api = fakeApi({ replies: [{ text: 'ok' }], models: takingCompaction });
    const headers: string[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/v1/messages')) {
        headers.push(new Request(url, init).headers.get('anthropic-beta') ?? '');
      }
      return api.fetch(url, init);
    }) as typeof globalThis.fetch;
    const service = claudeService({ key: 'test', models: claudeTiers, fetch, maxRetries: 0 });
    await service.converse!({ model: 'fast', prompt: 'And the margin?', ...input });
    return { body: api.sent[0], beta: headers[0] };
  };

  it('is sent the earlier chat as messages and asks the API to compact at the given threshold', async () => {
    const { body, beta } = await run({ earlier, compactAt: 125_000 });
    expect(body.context_management).toEqual({
      edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 125_000 } }],
    });
    expect(beta).toContain('compact-2026-01-12');
    const roles = (body.messages as { role: string }[]).map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'user']);
  });

  it('asks for compaction from the first turn of a conversation that has no earlier chat', async () => {
    const { body, beta } = await run({ compactAt: 125_000 });
    expect(body.context_management).toBeDefined();
    expect(beta).toContain('compact-2026-01-12');
  });

  it('asks for no compaction when it is not given a threshold', async () => {
    const { body, beta } = await run({});
    expect(body.context_management).toBeUndefined();
    expect(beta).not.toContain('compact-2026-01');
  });
});

describe('a new chat conversation on Google Cloud (Google managed)', () => {
  it('carries the beta in the anthropic-beta header, not the body, with the compaction edit in the body', async () => {
    const seen: { body: Record<string, unknown>; beta: string | null }[] = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push({ body: JSON.parse(String(init?.body)), beta: new Headers(init?.headers).get('anthropic-beta') });
      return Response.json({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } });
    }) as typeof globalThis.fetch;
    const service = cloudClaudeService({
      route: { provider: 'vertex' }, address: 'https://cloud.example/models',
      key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: { fast: 'f', standard: 's', thorough: 't' },
      fetch, retryMs: 1,
    });
    await service.converse!({ model: 'fast', prompt: 'q', earlier, compactAt: 125_000 });
    expect(seen[0].beta).toBe('compact-2026-01-12');
    expect(seen[0].body.anthropic_beta).toBeUndefined();
    expect(seen[0].body.anthropic_version).toBe('vertex-2023-10-16');
    expect(seen[0].body.context_management).toBeDefined();
  });
});

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** A reply as the streaming API sends it: a compaction block arrives whole in one delta (Anthropic's page). */
function streamed(reply: { content: { type: string; [k: string]: unknown }[]; usage: Record<string, unknown> }) {
  const { iterations, ...usage } = reply.usage;
  const start = { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage };
  const blocks = reply.content.map((block, index) => {
    if (block.type === 'compaction') {
      const { content, ...opening } = block;
      const content_block = { ...opening, content: null };
      return event('content_block_start', { type: 'content_block_start', index, content_block })
        + event('content_block_delta', {
          type: 'content_block_delta', index, delta: { type: 'compaction_delta', content },
        })
        + event('content_block_stop', { type: 'content_block_stop', index });
    }
    const opening = { type: 'text', text: '' };
    return event('content_block_start', { type: 'content_block_start', index, content_block: opening })
      + event('content_block_delta', {
        type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text },
      })
      + event('content_block_stop', { type: 'content_block_stop', index });
  });
  const end = event('message_delta', {
    type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { ...reply.usage, ...(iterations ? { iterations } : {}) },
  }) + event('message_stop', { type: 'message_stop' });
  const body = event('message_start', { type: 'message_start', message: start }) + blocks.join('') + end;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('a new chat conversation on Bedrock', () => {
  it('carries the beta and the compaction edit in the InvokeModel body', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } });
    }) as typeof globalThis.fetch;
    const service = cloudClaudeService({
      route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
      key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: { fast: 'f', standard: 's', thorough: 't' },
      fetch, retryMs: 1,
    });
    await service.converse!({ model: 'fast', prompt: 'q', earlier, compactAt: 125_000 });
    expect(bodies[0].anthropic_beta).toEqual(['compact-2026-01-12']);
    expect(bodies[0].context_management).toEqual({
      edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 125_000 } }],
    });
  });
});

describe('a compaction block in a reply', () => {
  it('is kept as returned and sent back unmodified, and the held tokens are the last iteration’s', async () => {
    const sent: { messages: { role?: string; content: unknown }[]; context_management?: unknown }[] = [];
    const betas: (string | null)[] = [];
    const replies = [
      {
        content: [
          { type: 'compaction', content: 'A summary.', encrypted_content: 'opaque' }, { type: 'text', text: 'ok' },
        ],
        usage: {
          input_tokens: 2_000, output_tokens: 100,
          iterations: [
            { type: 'compaction', input_tokens: 90_000, output_tokens: 900 },
            { type: 'message', input_tokens: 2_000, output_tokens: 100 },
          ],
        },
      },
      { content: [{ type: 'text', text: 'again' }], usage: { input_tokens: 2_200, output_tokens: 50 } },
    ];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/v1/models')) return Response.json(modelList());
      sent.push(JSON.parse(String(init?.body)));
      betas.push(new Request(url, init).headers.get('anthropic-beta'));
      return streamed(replies.shift()!);
    }) as typeof globalThis.fetch;
    const service = claudeService({ key: 'test', models: claudeTiers, fetch, maxRetries: 0 });
    const used: { input: number; output: number }[] = [];
    const start = { model: 'fast', prompt: 'a', earlier, compactAt: 125_000 };
    const first = await service.converse!(start, (u) => used.push(u as never));
    expect(first.tokens).toBe(2_100);
    expect(first.compacted).toBe(true);
    expect(used.reduce((sum, u) => sum + u.input + u.output, 0)).toBe(93_000);   // billed: every iteration
    const second = await service.converse!({
      model: 'fast', prompt: 'b', conversation: first.conversation, compactAt: 125_000,
    });
    expect(second.compacted).toBeUndefined();
    // the API refuses a request holding a compaction block unless it carries the edit and the beta (a 400)
    expect(sent[1].context_management).toEqual(sent[0].context_management);
    expect(betas[1]).toBe('compact-2026-01-12');
    // Anthropic: messages before the last compaction block are dropped (they are what the block replaces)
    expect(sent[1].messages.map((m) => m.role)).toEqual(['assistant', 'user']);
    const assistant = sent[1].messages.find((m) => Array.isArray(m.content)
      && m.content.some((b: { type: string }) => b.type === 'compaction'));
    expect(assistant!.content).toEqual([
      { type: 'compaction', content: 'A summary.', encrypted_content: 'opaque' }, { type: 'text', text: 'ok' },
    ]);
  });
});

describe('a compaction block the API returned with no summary', () => {
  it('is ignored: the messages stay and it is no compaction (Anthropic’s replay rule)', async () => {
    const sent: { messages: { role?: string; content: unknown }[] }[] = [];
    const replies = [
      {
        content: [{ type: 'compaction', content: null, encrypted_content: null }, { type: 'text', text: 'ok' }],
        usage: {
          input_tokens: 2_000, output_tokens: 100,
          iterations: [
            { type: 'compaction', input_tokens: 90_000, output_tokens: 0 },
            { type: 'message', input_tokens: 2_000, output_tokens: 100 },
          ],
        },
      },
      { content: [{ type: 'text', text: 'again' }], usage: { input_tokens: 2_200, output_tokens: 50 } },
    ];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/v1/models')) return Response.json(modelList());
      sent.push(JSON.parse(String(init?.body)));
      return streamed(replies.shift()!);
    }) as typeof globalThis.fetch;
    const service = claudeService({ key: 'test', models: claudeTiers, fetch, maxRetries: 0 });
    const first = await service.converse!({ model: 'fast', prompt: 'a', earlier, compactAt: 125_000 });
    expect(first.compacted).toBeUndefined();
    await service.converse!({ model: 'fast', prompt: 'b', conversation: first.conversation, compactAt: 125_000 });
    expect(sent[1].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
  });
});

describe('which Claude routes compact on the provider’s side', () => {
  const cloud = (provider: 'bedrock' | 'vertex') => cloudClaudeService({
    route: provider === 'bedrock' ? { provider, region: 'us-east-1' } : { provider },
    address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
    models: { fast: 'f', standard: 's', thorough: 't' },
  });

  it('the Claude API, Bedrock and Google Cloud do', () => {
    expect(claudeService({ key: 'test', models: claudeTiers }).compaction).toBe('server');
    expect(cloud('bedrock').compaction).toBe('server');
    expect(cloud('vertex').compaction).toBe('server');
  });
});

describe('heldTokens', () => {
  it('is the last message iteration, which is the context after compaction and any earlier iterations', () => {
    const usage = {
      input_tokens: 90_000, output_tokens: 1_500,
      iterations: [
        { type: 'compaction', input_tokens: 150_000, output_tokens: 3_000 },
        { type: 'message', input_tokens: 40_000, output_tokens: 500, cache_read_input_tokens: 10_000 },
        { type: 'message', input_tokens: 50_000, output_tokens: 1_000, cache_creation_input_tokens: 2_000 },
      ],
    };
    expect(heldTokens(usage as never)).toBe(50_000 + 2_000 + 1_000);
  });

  it('is the top-level count when the reply reports no iterations', () => {
    expect(heldTokens({ input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 1 } as never)).toBe(8);
  });
});

describe('a model that does not support the compaction edit', () => {
  const listing = (id: string, supported: boolean) => ({
    data: [{
      type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z', max_input_tokens: 200_000,
      max_tokens: 64_000, capabilities: { context_management: { supported: true, compact_20260112: { supported } } },
    }],
    has_more: false, first_id: id, last_id: id,
  });
  const run = async (supported: boolean) => {
    const sent: { context_management?: unknown }[] = [];
    const betas: (string | null)[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/v1/models')) return Response.json(listing('model-x', supported));
      sent.push(JSON.parse(String(init?.body)));
      betas.push(new Request(url, init).headers.get('anthropic-beta'));
      return streamed({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } });
    }) as typeof globalThis.fetch;
    const tiers = { fast: 'model-x', standard: 'model-x', thorough: 'model-x' };
    const service = claudeService({ key: 'test', models: tiers, fetch, maxRetries: 0 });
    await service.converse!({ model: 'fast', prompt: 'a', earlier, compactAt: 125_000 });
    return { sent, betas };
  };

  it('is sent no edit, as the model list says it returns an error to one', async () => {
    const { sent, betas } = await run(false);
    expect(sent[0].context_management).toBeUndefined();
    expect(betas[0]).toBeNull();
  });

  it('is sent the edit when the model list says it takes one', async () => {
    const { sent, betas } = await run(true);
    expect(sent[0].context_management).toBeDefined();
    expect(betas[0]).toBe('compact-2026-01-12');
  });
});
