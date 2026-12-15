// @vitest-environment node
// Structured outputs, Anthropic's page: the schema goes in `output_config.format` as `{type: 'json_schema', schema}`.
import { describe, expect, it } from 'vitest';
import { claudeTestService } from './claudeTestService';
import { fakeApi } from './claudeStandIn';
import { claudeTiers } from '../fixtures/claudeTiers';

/** the model list the direct API gives: `capabilities.structured_outputs.supported` says per model */
const listing = (supported: boolean) => [{
  id: claudeTiers.fast, display_name: 'Fast', capabilities: { structured_outputs: { supported } },
}];
const capable = (replies: object[]) => fakeApi({ replies, models: listing(true) });

const schema = {
  type: 'object',
  properties: { text: { type: 'string' }, need: { type: 'string' } },
  required: ['text'],
};

describe('a Claude call that names a reply schema', () => {
  it('sends the closed schema in output_config.format and no output_format', async () => {
    const api = capable([{ text: '{"text":"a"}' }]);
    await claudeTestService(api).complete({ model: 'fast', prompt: 'q', schema });
    const sent = api.sent[0] as Record<string, any>;
    expect(sent.output_config.format).toEqual({
      type: 'json_schema',
      schema: { ...schema, additionalProperties: false },
    });
    expect(sent.output_format).toBeUndefined();
  });

  it('keeps the model effort beside the format in one output_config', async () => {
    const api = capable([{ text: '{"text":"a"}' }]);
    const service = claudeTestService(api, { efforts: { fast: 'low' } });
    await service.complete({ model: 'fast', prompt: 'q', schema });
    expect((api.sent[0] as Record<string, any>).output_config).toMatchObject({
      effort: 'low', format: { type: 'json_schema' },
    });
  });

  it('sends no format to a model whose listing says structured outputs are not supported', async () => {
    const api = fakeApi({ replies: [{ text: 'x' }], models: listing(false) });
    await claudeTestService(api).complete({ model: 'fast', prompt: 'q', schema });
    expect((api.sent.at(-1) as Record<string, any>).output_config).toBeUndefined();
  });

  it('resolves an alias through the Models API, so a configured alias is sent the format', async () => {
    const models = [{
      id: 'claude-sonnet-4-5-20250929', aliases: ['claude-sonnet-4-5'], display_name: 'Sonnet',
      capabilities: { structured_outputs: { supported: true } },
    }];
    const api = fakeApi({ replies: [{ text: '{"text":"a"}' }], models });
    await claudeTestService(api, { models: { ...claudeTiers, fast: 'claude-sonnet-4-5' } })
      .complete({ model: 'fast', prompt: 'q', schema });
    expect((api.sent[0] as Record<string, any>).output_config.format.type).toBe('json_schema');
  });

  it('retrieves an alias once and keeps it for the next call', async () => {
    const models = [{
      id: 'claude-sonnet-4-5-20250929', aliases: ['claude-sonnet-4-5'], display_name: 'Sonnet',
      capabilities: { structured_outputs: { supported: true } },
    }];
    const api = fakeApi({ replies: [{ text: '{"text":"a"}' }, { text: '{"text":"b"}' }], models });
    const retrievals: string[] = [];
    const counting = {
      ...api,
      fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (/\/v1\/models\/[^/?]+$/.test(url)) retrievals.push(url);
        return api.fetch(input, init);
      }) as typeof fetch,
    };
    const service = claudeTestService(counting, { models: { ...claudeTiers, fast: 'claude-sonnet-4-5' } });
    await service.complete({ model: 'fast', prompt: 'q', schema });
    await service.complete({ model: 'fast', prompt: 'q', schema });
    expect(retrievals).toHaveLength(1);
  });

  it('sends no output_config when the call names no schema', async () => {
    const api = fakeApi([{ text: 'x' }]);
    await claudeTestService(api).complete({ model: 'fast', prompt: 'q' });
    expect((api.sent[0] as Record<string, any>).output_config).toBeUndefined();
  });

  it('sends no prefilled assistant turn and no citations with the format', async () => {
    const api = capable([{ text: '{"text":"a"}' }]);
    await claudeTestService(api).complete({ model: 'fast', prompt: 'q', files: [], schema });
    const sent = api.sent[0] as Record<string, any>;
    expect(sent.messages.at(-1).role).toBe('user');
    expect(JSON.stringify(sent)).not.toContain('"citations"');
  });
});
