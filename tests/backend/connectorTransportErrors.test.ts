// @vitest-environment node
// A connector that cannot reach its service keeps what the network said: fetch's own message is only "fetch failed",
// and the real reason (the code and the address) sits in its cause (Decision: No error is thrown away).
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { errorText } from '../../src/domain/result';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: { ...actual.control, timings: { ...actual.control.timings, modelCall: 30 } },
  };
});

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const question = { model: 'fast', prompt: 'q' } as const;

const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
const refusing = (async () => {
  throw new TypeError('fetch failed', { cause: refused });
}) as typeof fetch;

const connectors = {
  claude: () => claudeService({ key: 'k', models: claudeTiers, fetch: refusing, maxRetries: 0 }),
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
    expect(errorText(error)).toContain('connect ECONNREFUSED 127.0.0.1:9');
  });
});

describe('cloud transport diagnostics', () => {
  const sentinel = 'credential-echo-sentinel';
  const cloud = (fetch: typeof globalThis.fetch) => cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
    key: tokenHolder({ waitMs: 0, token: sentinel }), models: MODELS, fetch, retryMs: 1,
  });

  it('keeps the timeout reason when the body of a busy reply stalls', async () => {
    const service = cloud(async () => new Response(new ReadableStream(), {
      status: 503, headers: { 'retry-after': '0' },
    }));
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: 'unreachable', status: 503 });
    expect(errorText(error)).toMatch(/503: .*text could not be read: .*timeout/i);
  });

  it('redacts aggregate members and keeps their native causes', async () => {
    const group = new AggregateError([
      new Error(`echo ${sentinel}`, { cause: new Error('safe nested detail') }),
      new Error('second member'),
    ], 'transport group');
    group.errors.push(group);
    const service = cloud(async () => {
      throw group;
    });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect(errorText(error)).toContain('transport group | echo ***: safe nested detail | second member');
    expect(errorText(error).match(/second member/g)).toHaveLength(1);
    expect(inspect(error, { depth: null })).not.toContain(sentinel);
  });

  it('retains the deepest member of a transport aggregate without overflowing the call stack', async () => {
    let group = new Error(`network leaf ${sentinel}`);
    for (let depth = 0; depth < 15_000; depth += 1) {
      group = new AggregateError([group], 'transport group');
    }
    const service = cloud(async () => {
      throw group;
    });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(errorText(error).endsWith(' | network leaf ***')).toBe(true);
  });

  it('keeps nested classified causes without keeping echoed credentials or arbitrary fields', async () => {
    const socket = Object.assign(new Error(`socket detail: ${sentinel}\n診断`), {
      code: 'EIO', provider: 'test-provider', model: sentinel, token: sentinel, stopCut: true,
    });
    const transport = Object.assign(new Error(`transport detail: ${sentinel}`, { cause: socket }), {
      code: 'ERR_TEST_TRANSPORT', status: 502, model: { token: sentinel },
    });
    const service = cloud(async () => {
      throw transport;
    });
    const error = await service.complete(question).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: 'unreachable',
      cause: {
        message: 'transport detail: ***', code: 'ERR_TEST_TRANSPORT', status: 502,
        cause: {
          message: 'socket detail: ***\n診断', code: 'EIO', provider: 'test-provider', model: '***', stopCut: true,
        },
      },
    });
    expect(errorText(error)).toMatch(/^test-provider \(\*\*\*\): /);
    for (const rendered of [errorText(error), inspect(error, { depth: null })]) {
      expect(rendered).not.toContain(sentinel);
    }
  });
});
