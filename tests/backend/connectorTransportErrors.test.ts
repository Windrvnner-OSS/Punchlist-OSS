// @vitest-environment node
// A connector that cannot reach its service keeps what the network said: fetch's own message is only "fetch failed",
// and the real reason (the code and the address) sits in its cause (Decision: No error is thrown away).
import { describe, expect, it, vi } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { errorChainText } from '../../src/domain/result';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const question = { model: 'fast', prompt: 'q' } as const;

const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
const refusing = (async () => { throw new TypeError('fetch failed', { cause: refused }); }) as typeof fetch;

const connectors = {
  claude: () => claudeService({ key: 'k', fetch: refusing, maxRetries: 0 }),
  north: () => northService({
    address: 'https://north.example.com', token: tokenHolder({ waitMs: 0, token: 'good-token' }), models: MODELS,
    fetch: refusing, sleep: async () => {},
  }),
  openai: () => openAiService({
    base: 'https://models.example/v1', key: 'k1', models: MODELS, fetch: refusing, maxRetries: 0, retryMs: 1,
  }),
  bedrock: () => cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
    key: tokenHolder({ waitMs: 0, token: 'a-key' }), models: MODELS, fetch: refusing, retryMs: 1,
  }),
};

describe.each(Object.entries(connectors))('the %s connector', (_name, connect) => {
  it('says unreachable and keeps the network error with its code', async () => {
    const error = await connect().complete(question).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(errorChainText(error)).toContain('connect ECONNREFUSED 127.0.0.1:9');
  });
});
