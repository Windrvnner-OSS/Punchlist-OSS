// @vitest-environment node
// The per-tier reasoning effort setting: blank sends nothing; set, it goes in each API's own field.
import { describe, expect, it } from 'vitest';
import { checkControl, control } from '../../src/control';
import { modelService } from '../../src/backend/model';
import { tokenHolder } from '../../src/backend/signInToken';
import { openAiService } from '../../src/backend/openai';
import { fakeServer } from './openaiStandIn';
import { planServer, signedIn } from './chatgptStandIn';
import { fakeApi } from './claudeStandIn';
import { claudeTestService } from './claudeTestService';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const open = (api: ReturnType<typeof fakeServer>, more: Partial<Parameters<typeof openAiService>[0]> = {}) =>
  openAiService({
    base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: api.fetch, maxRetries: 0, retryMs: 1,
    ...more,
  });

describe('the reasoning effort setting', () => {
  it('is blank by default for every tier', () => {
    const { fastEffort, standardEffort, thoroughEffort } = control.models;
    expect([fastEffort, standardEffort, thoroughEffort]).toEqual(['', '', '']);
  });

  it('sends no reasoning field on either API when the tier has none', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }, { text: 'b' }] });
    await open(api).complete({ model: 'standard', prompt: 'x' });
    await open(api, { api: 'chat' }).complete({ model: 'standard', prompt: 'x' });
    for (const call of api.sent) {
      expect(call.body).not.toHaveProperty('reasoning');
      expect(call.body).not.toHaveProperty('reasoning_effort');
    }
  });

  it('sends the tier\'s effort as reasoning.effort on the Responses API', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }, { text: 'b' }] });
    const s = open(api, { efforts: { fast: 'minimal', thorough: 'high' } });
    await s.complete({ model: 'thorough', prompt: 'x' });
    await s.complete({ model: 'standard', prompt: 'x' });
    expect(api.sent[0].body.reasoning).toEqual({ effort: 'high' });
    expect(api.sent[1].body).not.toHaveProperty('reasoning');
  });

  it('sends it as reasoning_effort on chat completions', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }] });
    await open(api, { api: 'chat', efforts: { fast: 'low' } }).complete({ model: 'fast', prompt: 'x' });
    expect(api.sent[0].body.reasoning_effort).toBe('low');
    expect(api.sent[0].body).not.toHaveProperty('reasoning');
  });

  it('sends it on the ChatGPT account route too', async () => {
    const server = planServer([{ text: 'a' }]);
    const s = openAiService({
      base: 'https://plan.example.test/v1', key: signedIn(),
      models: { fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' },
      fetch: server.fetch, route: 'chatgpt', maxRetries: 1, retryMs: 1, efforts: { standard: 'low' },
    });
    await s.complete({ model: 'standard', prompt: 'x' });
    expect(server.sent.find((c) => c.path === '/v1/responses')?.body.reasoning).toEqual({ effort: 'low' });
  });

  it('accepts a blank or lower-case effort and names a bad one', () => {
    const with_ = (value: string) => ({ ...control, models: { ...control.models, fastEffort: value } });
    expect(checkControl(with_('medium'))).toEqual([]);
    expect(checkControl(with_(''))).toEqual([]);
    expect(checkControl(with_('High 5'))).toEqual(['models.fastEffort must be lower-case letters, like medium.']);
  });

  it('names two tiers that share a model but differ in effort', () => {
    const models = { ...control.models, fast: 'one', standard: 'one', fastEffort: 'low', standardEffort: '' };
    expect(checkControl({ ...control, models })).toEqual([
      "models.fastEffort and models.standardEffort must match: both tiers use the model 'one'.",
    ]);
  });

  it('is forwarded from the control file to the service, on a conversation turn too', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }] });
    const models = {
      ...control.models, service: 'openai' as const, address: 'https://models.example/v1',
      standard: 'mid', standardEffort: 'high',
    };
    const token = tokenHolder({ token: 'k', details: { kind: 'apiKey' } });
    const { service } = modelService({ config: { ...control, models }, fetch: api.fetch, token });
    await service.converse!({ model: 'mid', prompt: 'hi' });
    expect(api.sent[0].body.reasoning).toEqual({ effort: 'high' });
  });
});

describe('the reasoning effort on direct Claude', () => {
  const claudeAt = (efforts: Record<string, string>) => {
    const api = fakeApi([{ text: 'a' }, { text: 'b' }]);
    return { api, service: claudeTestService(api, { efforts }) };
  };

  it('sends the tier\'s effort as output_config.effort and nothing for a blank tier', async () => {
    const { api, service } = claudeAt({ thorough: 'high' });
    await service.complete({ model: 'thorough', prompt: 'x' });
    await service.complete({ model: 'fast', prompt: 'x' });
    expect(api.sent[0].output_config).toEqual({ effort: 'high' });
    expect(api.sent[1]).not.toHaveProperty('output_config');
  });
});

describe('the reasoning effort from the control file, per service', () => {
  const answer = () => Response.json({
    content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 },
  });
  const bodiesFrom = async (
    service: 'bedrock' | 'vertex', effort: string, model = 'fast-model',
  ) => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (_: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return answer();
    }) as typeof globalThis.fetch;
    const models = {
      ...control.models, service, address: 'https://cloud.example/models', fast: model, fastEffort: effort,
    };
    const config = { ...control, models, bedrock: { ...control.bedrock, region: 'us-east-1' } };
    const token = tokenHolder({ token: 'k', details: { kind: 'apiKey' } });
    await modelService({ config, fetch, token }).service.complete({ model: 'fast', prompt: 'q' });
    return bodies;
  };

  it('sends output_config.effort to Bedrock', async () => {
    expect((await bodiesFrom('bedrock', 'high'))[0].output_config).toEqual({ effort: 'high' });
  });

  it('sends output_config.effort to Vertex AI, and nothing to either when blank', async () => {
    expect((await bodiesFrom('vertex', 'high'))[0].output_config).toEqual({ effort: 'high' });
    expect((await bodiesFrom('vertex', ''))[0]).not.toHaveProperty('output_config');
    expect((await bodiesFrom('bedrock', ''))[0]).not.toHaveProperty('output_config');
  });

  it('adds the Opus 4.5 effort beta on Bedrock only', async () => {
    const opus = 'anthropic.claude-opus-4-5-20251101-v1:0';
    expect((await bodiesFrom('bedrock', 'high', opus))[0].anthropic_beta).toEqual(['effort-2025-11-24']);
    expect((await bodiesFrom('bedrock', 'high'))[0]).not.toHaveProperty('anthropic_beta');
    expect((await bodiesFrom('vertex', 'high', opus))[0]).not.toHaveProperty('anthropic_beta');
  });

  it('reaches direct Claude, on a tool-result turn too, from the control file', async () => {
    const api = fakeApi([{ tool: { id: 'tu_1', name: 'search', input: {} } }, { text: 'done' }]);
    const models = {
      ...control.models, service: 'claude' as const, thorough: 'claude-opus-5-5', thoroughEffort: 'high',
    };
    const token = tokenHolder({ token: 'k', details: { kind: 'apiKey' } });
    const { service } = modelService({ config: { ...control, models }, fetch: api.fetch, token });
    const tools = [{ name: 'search', description: 'Search.', parameters: { type: 'object' } }];
    const first = await service.converse!({ model: 'claude-opus-5-5', prompt: 'hi', tools });
    await service.converse!({
      model: 'claude-opus-5-5', prompt: 'next', conversation: first.conversation, tools,
      results: first.calls?.map((c) => ({ id: c.id, text: 'found' })),
    });
    expect(api.sent.map((body) => body.output_config)).toEqual([{ effort: 'high' }, { effort: 'high' }]);
  });
});

describe('the reasoning effort on chat completions from the control file', () => {
  it('goes out as reasoning_effort on a conversation turn of a gateway', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }] });
    const models = {
      ...control.models, service: 'gateway' as const, api: 'chat' as const,
      address: 'https://models.example/v1', standard: 'mid', standardEffort: 'medium',
    };
    const token = tokenHolder({ token: 'k', details: { kind: 'apiKey' } });
    const { service } = modelService({ config: { ...control, models }, fetch: api.fetch, token });
    await service.converse!({ model: 'mid', prompt: 'hi' });
    expect(api.sent[0].body.reasoning_effort).toBe('medium');
  });
});
