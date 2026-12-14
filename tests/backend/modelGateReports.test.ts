import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// Every connector tells the gate on parallel model work when the service says it is busy (parallel checks), and a
// busy reply is still asked again as many times as before.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as gateReporting from '../../src/backend/modelGate';
import { modelGate, reportBusyResponse } from '../../src/backend/modelGate';
import { claudeTestService } from './claudeTestService';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { fakeApi } from './claudeStandIn';
import { fakeServer } from './openaiStandIn';

vi.setConfig(processDeadlines('testTimeout'));

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

afterEach(() => vi.restoreAllMocks());

describe('a busy reply is reported to the gate', () => {
  it('by the Claude connector, once for each busy attempt, with the wait the service named', async () => {
    const report = vi.spyOn(gateReporting, 'reportBusyResponse');
    const throttled = vi.spyOn(modelGate, 'throttled');
    const api = fakeApi();
    let asked = 0;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(new Request(url, init).url).pathname === '/v1/messages' && asked++ < 2) {
        return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
      }
      return api.fetch(url, init);
    }) as typeof globalThis.fetch;
    const service = claudeTestService({ fetch }, { maxRetries: undefined });
    expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
    expect(report.mock.calls.filter(([status]) => status === 429)).toHaveLength(2);
    expect(throttled.mock.calls).toEqual([[0], [0]]);
  });

  it.each([['rate_limit_error', 429], ['overloaded_error', 529], ['api_error', 500], ['timeout_error', 504]])(
    'by the Claude connector for a %s event after the stream began, with no wait, as for HTTP %i',
    async (type) => {
      const report = vi.spyOn(gateReporting, 'reportBusyResponse');
      const throttled = vi.spyOn(modelGate, 'throttled');
      const api = fakeApi([{ text: 'part', streamError: { type, message: 'busy' } }]);
      await expect(claudeTestService(api).complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(/busy/);
      expect(report).toHaveBeenCalledTimes(1);
      expect(throttled.mock.calls).toEqual([[undefined]]);
    },
  );

  it('by the cloud connector, with the wait the service named, or none', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const waits = ['0', undefined];
    let asked = 0;
    const fetch = (async () => {
      if (asked < waits.length) {
        const wait = waits[asked++];
        return new Response(null, { status: 429, headers: wait === undefined ? {} : { 'retry-after': wait } });
      }
      return json({ content: [{ type: 'text', text: 'fine' }], usage: { input_tokens: 1, output_tokens: 1 } });
    }) as typeof globalThis.fetch;
    const service = cloudClaudeService({
      route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
      key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: MODELS, fetch, retryMs: 1,
    });
    await service.complete({ model: 'fast', prompt: 'q' });
    expect(throttled.mock.calls).toEqual([[0], [undefined]]);
  });

  it.each(['responses', 'chat'] as const)('by the OpenAI-route connector on the %s API', async (api) => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const server = fakeServer({ replies: [{ status: 429 }, { status: 503 }, { text: 'fine' }] });
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: server.fetch, api, maxRetries: 2,
      retryMs: 1,
    });
    expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
    expect(throttled).toHaveBeenCalledTimes(2);
  });

  it('by the North connector', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    let asked = 0;
    const fetch = (async () => (asked++ < 2 ? json({ detail: 'busy' }, 503) : json({ ok: true }))) as
      typeof globalThis.fetch;
    const service = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS, fetch,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)), pollMs: 1,
    });
    await service.checkSignIn!();
    expect(asked).toBe(3);
    expect(throttled).toHaveBeenCalledTimes(2);
  });

  it('not for a connection that could not be made, which is retried without a busy reply', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const server = fakeServer({ replies: [{ text: 'fine' }] });
    let refused = false;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!refused) {
        refused = true;
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      }
      return server.fetch(url, init);
    }) as typeof globalThis.fetch;
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch, maxRetries: 2, retryMs: 1,
    });
    expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
    expect(refused).toBe(true);
    expect(throttled).not.toHaveBeenCalled();
  });

  it('not for a North reply that asks to be tried again but is not a busy status', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    let asked = 0;
    const fetch = (async () => (asked++ < 1
      ? json({ error_code: 'transient', is_retryable: true, message: 'try again' }, 400) : json({ ok: true }))
    ) as typeof globalThis.fetch;
    const service = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS, fetch,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)), pollMs: 1,
    });
    await service.checkSignIn!();
    expect(asked).toBe(2);
    expect(throttled).not.toHaveBeenCalled();
  });
});

it('reports only 408, 429 and 5xx, without reading a delay for other statuses', () => {
  const throttle = vi.spyOn(modelGate, 'throttled').mockImplementation(() => {});
  const delay = vi.fn(() => 0);
  const eligible = new Set([408, 429, ...Array.from({ length: 100 }, (_, index) => index + 500)]);
  for (let status = 100; status <= 599; status++) {
    throttle.mockClear();
    delay.mockClear();
    reportBusyResponse(status, delay);
    expect(throttle.mock.calls, `HTTP ${status}`).toEqual(eligible.has(status) ? [[0]] : []);
    expect(delay).toHaveBeenCalledTimes(eligible.has(status) ? 1 : 0);
  }
  throttle.mockClear();
  reportBusyResponse(429, () => undefined);
  expect(throttle.mock.calls).toEqual([[undefined]]);
});

const address = 'https://models.example';
const question = { model: 'fast', prompt: 'Check the notice period in the supply agreement.' };

const connectors = {
  claude: (fetch: typeof globalThis.fetch) =>
    claudeTestService({ fetch }, { key: 'fixture-key' }),
  azure: (fetch: typeof globalThis.fetch) =>
    openAiService({ base: address, route: 'azure', key: 'fixture-key', models: MODELS, fetch, maxRetries: 0 }),
  north: (fetch: typeof globalThis.fetch) =>
    northService({ address, token: tokenHolder({ token: 'fixture-key' }), models: MODELS, fetch, busyTries: 1 }),
  cloud: (fetch: typeof globalThis.fetch) =>
    cloudClaudeService({
      route: { provider: 'vertex' }, address, key: tokenHolder({ token: 'fixture-key' }),
      models: MODELS, fetch, retryMs: 1,
    }),
};

it.each(Object.entries(connectors))('%s reports 408 but not 409 or a vetoed 503', async (_, connect) => {
  const throttle = vi.spyOn(modelGate, 'throttled').mockImplementation(() => {});
  for (const status of [408, 409, 503]) {
    throttle.mockClear();
    const headers = { 'retry-after': '0', 'x-should-retry': status === 503 ? 'false' : 'true' };
    const client = connect(async () => new Response('Model service refusal', { status, headers }));
    await expect(client.complete(question)).rejects.toMatchObject({ status });
    if (status === 408) {
      expect(throttle).toHaveBeenCalledWith(0);
    } else {
      expect(throttle).not.toHaveBeenCalled();
    }
  }
});

it.each([
  ['azure', 12], ['north', 2000], ['cloud', undefined],
] as const)('%s passes its own retry delay to the gate', async (name, delay) => {
  const throttle = vi.spyOn(modelGate, 'throttled').mockImplementation(() => {});
  const client = connectors[name](async () => Response.json({
    message: 'Service busy', details: { retry_after_seconds: 2 },
  }, { status: 429, headers: { 'retry-after-ms': '12' } }));
  await expect(client.complete(question)).rejects.toMatchObject({ status: 429 });
  expect(throttle).toHaveBeenCalled();
  expect(throttle.mock.calls.every(([after]) => after === delay)).toBe(true);
});

it.each(['insufficient_quota', 'context_length_exceeded'])('does not report an OpenAI %s 429', async (code) => {
  const throttle = vi.spyOn(modelGate, 'throttled').mockImplementation(() => {});
  const client = connectors.azure(async () => Response.json({
    error: { code, message: 'Model service refusal' },
  }, { status: 429 }));
  await expect(client.complete(question)).rejects.toMatchObject({ status: 429 });
  expect(throttle).not.toHaveBeenCalled();
});
