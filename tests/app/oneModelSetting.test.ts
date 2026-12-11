// @vitest-environment node
// One fast, standard and thorough model setting, one address, one API style and one client ID serve every provider
// (decision: one model setting in the control file applies to every provider).
import { describe, expect, it } from 'vitest';
import { checkControl, control, type Control, type ModelProvider } from '../../src/control';
import { modelService } from '../../src/backend/model';
import { tokenHolder } from '../../src/backend/signInToken';
import { noted } from '../../src/ports/errorNotes';

const REMOVED_KEYS = [
  'north.address', 'openai', 'chatgpt', 'vertex',
  'models.northFast', 'models.claudeFast', 'models.openaiFast', 'models.northThorough',
  'models.openaiStandard',
  'gateway.address', 'gateway.api', 'gateway.clientId', 'gateway.fast', 'gateway.standard', 'gateway.thorough',
  'azure.address', 'azure.clientId', 'azure.fast', 'azure.thorough',
  'bedrock.address', 'bedrock.fast', 'bedrock.standard', 'bedrock.thorough',
];
const valueAt = (c: Control, path: string): unknown => {
  const [group, key] = path.split('.');
  const entries = (c as unknown as Record<string, Record<string, unknown> | undefined>)[group];
  return key === undefined ? entries : entries?.[key];
};

const ADDRESSES: Record<string, string> = {
  north: 'https://models.example.test',
  openai: 'https://models.example.test/v1',
  gateway: 'https://models.example.test/v1',
  azure: 'https://models.example.test/openai/v1',
  bedrock: 'https://models.example.test',
  vertex: 'https://models.example.test/v1/projects/p/locations/global/publishers/anthropic/models',
};

function configured(service: ModelProvider, api: 'chat' | 'responses' = 'responses'): Control {
  return {
    ...control,
    bedrock: { ...control.bedrock, region: 'us-east-1' },
    models: {
      ...control.models, service, api, address: ADDRESSES[service] ?? '',
      fast: 'shared-fast', standard: 'shared-standard', thorough: 'shared-thorough',
    },
  };
}

/** What the service sent on its first request: the URL and the body, where the model name travels. */
async function firstRequest(config: Control, tier: 'fast' | 'standard' | 'thorough') {
  const sent: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    sent.push(`${String(url)} ${String(init?.body ?? '')}`);
    return Response.json({}, { status: 400 });
  };
  const token = tokenHolder({ token: 'test-token', details: { kind: 'apiKey' } });
  const { service } = modelService({ config, fetch, token });
  await service
    .complete({ model: tier, prompt: 'Hello' })
    .catch((error) => noted(error, 'a failure this test lets happen'));
  return sent[0] ?? '';
}

describe('one model setting for every provider', () => {
  it.each(REMOVED_KEYS)('has no %s setting', (path) => {
    expect(valueAt(control, path)).toBeUndefined();
  });

  it('ships the shared API defaults, service label and usable numeric settings', () => {
    expect(control.models).toMatchObject({ service: 'claude', address: '', api: 'responses' });
    expect(control.signIn.clientId).toBe('');
    expect(control.names.service.trim()).toBe('Intelligence');
    expect(control.limits).toMatchObject({ aiRetries: 2, searchCalls: 15, deepOfferPercent: 20 });
    expect(checkControl({ ...control, limits: { ...control.limits, aiRetries: 0, deepOfferPercent: 0 } })).toEqual([]);
  });

  it('ships the Claude names for the three tiers', () => {
    const { fast, standard, thorough } = control.models;
    expect({ fast, standard, thorough }).toEqual({
      fast: 'claude-haiku-5-5', standard: 'claude-sonnet-5-5', thorough: 'claude-opus-5-5',
    });
  });

  const providers = ['north', 'openai', 'gateway', 'azure', 'bedrock', 'vertex', 'chatgpt'] as const;
  it.each(providers)('%s reads its models and address from the shared settings', async (provider) => {
    const config = configured(provider);
    for (const tier of ['fast', 'standard', 'thorough'] as const) {
      const sent = await firstRequest(config, tier);
      expect(sent, `${provider} ${tier}`).toContain(`shared-${tier}`);
    }
    if (provider !== 'chatgpt') expect(await firstRequest(config, 'fast')).toContain('models.example.test');
  });

  it('sends each Claude tier to its own shared model', async () => {
    for (const tier of ['fast', 'standard', 'thorough'] as const) {
      expect(await firstRequest(configured('claude'), tier)).toContain(`shared-${tier}`);
    }
  });

  it('asks a gateway the way models.api says, and an OpenAI-compatible server too', async () => {
    for (const provider of ['gateway', 'openai'] as const) {
      expect(await firstRequest(configured(provider, 'chat'), 'fast'), provider).toContain('/chat/completions');
      expect(await firstRequest(configured(provider, 'responses'), 'fast'), provider).toContain('/responses');
    }
  });

  it('ignores models.api for Azure, which always uses the Responses API', async () => {
    expect(await firstRequest(configured('azure', 'chat'), 'fast')).toContain('/responses');
  });

  it('keeps the shared defaults valid for the default Claude service', () => {
    expect(checkControl(control)).toEqual([]);
  });
});
