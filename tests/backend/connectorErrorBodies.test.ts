// @vitest-environment node
// A service's refusal is kept whole: a body that is not JSON (a proxy's page) is not cut short or replaced by the
// status text (Decision: No error is thrown away).
import { describe, expect, it } from 'vitest';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const question = { model: 'fast', prompt: 'q' } as const;
const page = `${'<p>The gateway refused this request because of its policy.</p>'.repeat(8)}<p>END OF THE PAGE</p>`;
const refusing = (async () => new Response(page, { status: 400, statusText: 'Bad Request' })) as typeof fetch;

describe('a refusal that is not JSON', () => {
  it('is kept whole by the OpenAI-compatible connector', async () => {
    const service = openAiService({ base: 'https://models.example/v1', key: 'k1', models: MODELS, fetch: refusing });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('END OF THE PAGE');
  });

  it('is kept by the North connector instead of the status text', async () => {
    const service = northService({
      address: 'https://north.example.com', token: tokenHolder({ waitMs: 0, token: 'good-token' }), models: MODELS,
      fetch: refusing,
    });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('END OF THE PAGE');
    expect((error as Error).message).not.toContain('Bad Request');
  });
});
