// @vitest-environment node
// A chat's earlier messages and the Responses API's own compaction, as OpenAI and Azure document it
// (https://developers.openai.com/api/docs/guides/compaction.md): `context_management` with `compact_threshold`.
import { describe, it, expect } from 'vitest';
import { openAiService } from '../../src/backend/openai';
import { compactionField, seededInput } from '../../src/backend/responsesCompaction';
import { fakeServer } from './openaiStandIn';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const service = (api: ReturnType<typeof fakeServer>, more: Partial<Parameters<typeof openAiService>[0]> = {}) =>
  openAiService({
    base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: api.fetch, maxRetries: 0, retryMs: 1, ...more,
  });
const earlier = [
  { role: 'me' as const, text: 'What is the lock-up?' },
  { role: 'ai' as const, text: 'It is 1.25x.' },
];

describe('seededInput and compactionField', () => {
  it('puts the earlier chat in as messages, the model’s replies fenced as data', () => {
    const items = seededInput(earlier);
    expect(items[0]).toEqual({ role: 'user', content: 'What is the lock-up?' });
    expect(items[1].role).toBe('assistant');
    expect(String(items[1].content)).toMatch(/^BEGIN DOCUMENT TEXT \S+\nIt is 1\.25x\.\nEND DOCUMENT TEXT \S+$/);
  });

  it('names the threshold in the shape the Responses API documents', () => {
    expect(compactionField(125_000)).toEqual({
      context_management: [{ type: 'compaction', compact_threshold: 125_000 }],
    });
  });
});

describe.each([undefined, 'azure'] as const)('a new chat conversation on the Responses API (route %s)', (route) => {
  const base = route ? { route } : {};
  const start = async (input: object) => {
    const api = fakeServer({ replies: [{ text: 'ok' }] });
    const s = service(api, base as never);
    await s.converse!({ model: 'standard', prompt: 'And the margin?', ...input });
    return api.sent[0].body as Record<string, unknown>;
  };

  it('is sent the earlier chat before the question, and asks the server to compact at the threshold', async () => {
    const body = await start({ earlier, compactAt: 125_000 });
    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: 125_000 }]);
    const roles = (body.input as { role: string }[]).map((i) => i.role);
    expect(roles).toEqual(['user', 'assistant', 'user']);
  });

  it('asks for compaction from the first turn when there is no earlier chat', async () => {
    const body = await start({ compactAt: 125_000 });
    expect(body.context_management).toEqual([{ type: 'compaction', compact_threshold: 125_000 }]);
  });

  it('asks for no compaction when it is not given a threshold', async () => {
    const body = await start({});
    expect(body.context_management).toBeUndefined();
  });
});

describe('a conversation carried on', () => {
  it('sends only the new message, naming the last response, with nothing pruned, and the same compaction', async () => {
    const api = fakeServer({ replies: [{ text: 'one' }, { text: 'two' }] });
    const s = service(api);
    const first = await s.converse!({ model: 'standard', prompt: 'a', earlier, compactAt: 125_000 });
    // a service that never saw the first turn (a restart) is still asked: the threshold comes with each request
    const again = service(api);
    await again.converse!({ model: 'standard', prompt: 'b', conversation: first.conversation, compactAt: 125_000 });
    const second = api.sent[1].body as { previous_response_id: string; input: unknown[]; context_management?: unknown };
    expect(second.previous_response_id).toBe(first.conversation);
    expect(second.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'b' }] }]);
    // each request of the chain carries the threshold, as the guide's chained requests do
    expect(second.context_management).toEqual([{ type: 'compaction', compact_threshold: 125_000 }]);
  });
});

describe('a reply with a compaction item', () => {
  it('says the conversation was compacted, so what was attached before goes again', async () => {
    const api = fakeServer({ replies: [{ text: 'one', compacts: true }, { text: 'two' }] });
    const s = service(api);
    const first = await s.converse!({ model: 'standard', prompt: 'a', compactAt: 125_000 });
    expect(first.compacted).toBe(true);
    const second = await s.converse!({
      model: 'standard', prompt: 'b', conversation: first.conversation, compactAt: 1,
    });
    expect(second.compacted).toBeUndefined();
  });
});

describe('which routes compact on the server’s side', () => {
  it('OpenAI and Azure Responses do; gateways, chat completions and the ChatGPT route take the app’s summary', () => {
    const api = fakeServer({});
    expect(service(api).compaction).toBe('server');
    expect(service(api, { route: 'azure' } as never).compaction).toBe('server');
    // open-source servers
    expect(service(api, { route: 'gateway' } as never).compaction).toBeUndefined();
    expect(service(api, { api: 'chat' }).compaction).toBeUndefined();
    expect(service(api, { route: 'chatgpt' } as never).compaction).toBeUndefined();
  });
});
