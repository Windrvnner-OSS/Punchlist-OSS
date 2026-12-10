// @vitest-environment node
// A service's refusal is kept whole: a body that is not JSON (a proxy's page) is not cut short or replaced by the
// status text (Decision: No error is thrown away).
import { describe, expect, it } from 'vitest';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { errorChainText } from '../../src/domain/result';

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

describe('a refusal that echoes the request', () => {
  const echoing = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const sent = headers.get('authorization');
    return new Response(`bad request carrying ${sent}`, { status: 400 });
  }) as typeof fetch;

  it('leaves the credential out of what the OpenAI-compatible connector says', async () => {
    const service = openAiService({
      base: 'https://models.example/v1', key: 'secret-key-1', models: MODELS, fetch: echoing,
    });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('bad request carrying Bearer ***');
    expect((error as Error).message).not.toContain('secret-key-1');
  });

  it('leaves the credential out of what the North connector says', async () => {
    const service = northService({
      address: 'https://north.example.com', token: tokenHolder({ waitMs: 0, token: 'secret-token-2' }),
      models: MODELS, fetch: echoing,
    });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('bad request carrying Bearer ***');
    expect((error as Error).message).not.toContain('secret-token-2');
  });
});

describe('a successful reply that contains the credential text', () => {
  it('is returned as the service sent it', async () => {
    const listing = (async () => new Response(
      JSON.stringify({ data: [{ id: 'file_dummy_123', filename: 'dummy notes.txt', purpose: 'user_data' }] }),
      { status: 200 },
    )) as typeof fetch;
    const service = openAiService({ base: 'https://models.example/v1', key: 'dummy', models: MODELS, fetch: listing });
    expect(await service.list()).toEqual([{ id: 'file_dummy_123', name: 'dummy notes.txt' }]);
  });
});

describe('a permission refusal whose body cannot be read', () => {
  const unreadable = (async () => {
    const body = new ReadableStream({
      start: (controller) => controller.error(new Error('stream broke: unique-reason')),
    });
    return new Response(body, { status: 403 });
  }) as typeof fetch;

  it('says why the body is missing, in both connectors', async () => {
    const openai = openAiService({ base: 'https://models.example/v1', key: 'k1', models: MODELS, fetch: unreadable });
    const north = northService({
      address: 'https://north.example.com', token: tokenHolder({ waitMs: 0, token: 'good-token' }), models: MODELS,
      fetch: unreadable,
    });
    for (const service of [openai, north]) {
      const error = await service.complete(question).catch((thrown: unknown) => thrown);
      expect((error as Error).message).toContain('unique-reason');
    }
  });
});

it('keeps the exact 404 body when a stored conversation is gone', async () => {
  const body = 'The stored response expired.\n古い応答はありません。';
  const service = openAiService({
    base: 'https://models.example/v1', key: 'k1', models: MODELS,
    fetch: async () => new Response(body, { status: 404 }),
  });
  const error = await service.converse!({ ...question, conversation: 'expired' }).catch((thrown: unknown) => thrown);
  expect(error).toMatchObject({ code: 'gone', cause: { status: 404, cause: body } });
  expect(errorChainText(error)).toContain(body);
});
