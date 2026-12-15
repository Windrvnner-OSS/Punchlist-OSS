// @vitest-environment node
// Each connector names its own provider and the model of the call in its errors, whatever the configured provider is,
// and keeps the provider's exact words (docs/decisions.md: CLI output, errors and logs keep the provider name).
import { describe, expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { PROVIDER_NAMES } from '../../src/control';
import { fakeApi } from './claudeStandIn';
import { claudeTiers } from '../fixtures/claudeTiers';
import { fakeServer } from './openaiStandIn';

const MODELS = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };
const SAID = 'the provider says this exactly';
const refusal = () => Response.json({ error: { message: SAID }, message: SAID }, { status: 400 });

describe('a refused request names the provider that refused it, the model asked and the provider\'s words', () => {
  it.each(['openai', 'azure', 'gateway'] as const)('on the %s route of the OpenAI connector', async (provider) => {
    const api = fakeServer({ replies: [{ status: 400, error: { message: SAID } }] });
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k', models: MODELS, fetch: api.fetch, provider,
      ...(provider === 'openai' ? {} : { route: provider }),
    });
    const failure = await service.complete({ model: 'fast', prompt: 'q' }).catch((e: Error) => e);
    expect((failure as Error).message).toBe(`${PROVIDER_NAMES[provider]} (fast-model) said 400: ${SAID}`);
  });

  it.each(['bedrock', 'vertex'] as const)('on the %s route of the cloud Claude connector', async (provider) => {
    const route = provider === 'bedrock' ? { provider, region: 'us-east-1' } as const : { provider } as const;
    const service = cloudClaudeService({
      route, address: 'https://cloud.example/models', key: tokenHolder({ token: 'k', waitMs: 0 }), models: MODELS,
      fetch: (async () => refusal()) as typeof fetch,
    });
    const failure = await service.complete({ model: 'fast', prompt: 'q' }).catch((e: Error) => e);
    const start = `${PROVIDER_NAMES[provider]} (fast-model) said 400: `;
    expect((failure as Error).message.startsWith(start)).toBe(true);
    expect((failure as Error).message).toContain(SAID);
  });

  it('on the Anthropic connector', async () => {
    const body = { type: 'error', error: { type: 'invalid_request_error', message: SAID } };
    const api = fakeApi([{ status: 400, body }]);
    const service = claudeService({
      key: 'k', models: claudeTiers, fetch: api.fetch, maxRetries: 0, provider: 'claude',
    });
    const failure = await service.complete({ model: 'fast', prompt: 'q' }).catch((e: Error) => e);
    expect((failure as Error).message).toContain(`${PROVIDER_NAMES.claude} (${claudeTiers.fast}) said 400: `);
    expect((failure as Error).message).toContain(SAID);
  });

  it('on the North connector', async () => {
    const service = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'north-token', waitMs: 0 }), models: MODELS,
      fetch: (async () => Response.json({ error_code: 'bad_request', message: SAID }, { status: 400 })) as typeof fetch,
    });
    const failure = await service.complete({ model: 'fast', prompt: 'q' }).catch((e: Error) => e);
    expect((failure as Error).message).toBe(`${PROVIDER_NAMES.north} (fast-model) said 400 bad_request: ${SAID}`);
  });
});
