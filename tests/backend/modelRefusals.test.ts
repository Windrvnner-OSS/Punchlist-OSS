import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import { claudeTestService } from './claudeTestService';
import { modelGate } from '../../src/backend/modelGate';
import { openAiService } from '../../src/backend/openai';
import { northService } from '../../src/backend/north';
import { retrier } from '../../src/backend/retry';
import { tokenHolder } from '../../src/backend/signInToken';

vi.setConfig(processDeadlines('testTimeout'));

const models = { fast: 'test-fast', standard: 'test-standard', thorough: 'test-thorough' };
const question = { model: 'fast', prompt: 'Check the evidence' };
const message = 'Monthly API credit limit reached. Try again at 08:00 UTC.';

it.each([
  [429, 'contract_spend_limit_reached'],
  [429, 'enforced_spend_limit_reached'],
  [402, 'linked_organization_spend_limit_reached'],
])('the SDK immediately propagates a cap on HTTP %s (%s)', async (status, code) => {
  const fetch = vi.fn(async () => Response.json({
    type: 'error', error: { type: 'rate_limit_error', message, details: { error_code: code } },
  }, { status, headers: { 'retry-after-ms': '1' } }));
  const throttle = vi.spyOn(modelGate, 'throttled');
  try {
    const client = claudeTestService({ fetch }, { key: 'test-key', models, maxRetries: 2 });
    await expect(client.complete(question)).rejects.toMatchObject({
      code: 'unreachable', reason: 'quota', status, message, cause: message,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(throttle).not.toHaveBeenCalled();
  } finally {
    throttle.mockRestore();
  }
});

it('a 429 without a documented cap code remains busy even when its wording mentions a cap', async () => {
  const fetch = vi.fn(async () => Response.json({
    type: 'error', error: { type: 'rate_limit_error', message },
  }, { status: 429, headers: { 'retry-after-ms': '1' } }));
  const client = claudeTestService({ fetch }, { key: 'test-key', models, maxRetries: 1 });
  const failure = await client.complete(question).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: 'unreachable', status: 429 });
  expect(failure).not.toHaveProperty('reason');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('100 calls through the model gate see the cap once and leave its concurrency unchanged', async () => {
  const fetch = vi.fn(async () => Response.json({
    error: { code: 'insufficient_quota', message },
  }, { status: 429, headers: { 'retry-after': '0' } }));
  const client = openAiService({
    base: 'https://models.example', key: 'test-key', models, fetch, maxRetries: 2, provider: 'openai',
  });
  const limit = modelGate.limit();
  await Promise.all(Array.from({ length: 120 }, async () => {
    const release = await modelGate.acquire();
    try {
      await expect(client.complete(question)).rejects.toMatchObject({
        reason: 'quota', message: `OpenAI (${models.fast}) said 429: ${message}`,
      });
    } finally {
      release();
    }
  }));
  expect(fetch).toHaveBeenCalledTimes(120);
  expect(modelGate.limit()).toBe(limit);
});

it('keeps a 200 proxy page from North as a plain model failure with its text', async () => {
  const html = '<html>Unexpected proxy page</html>';
  const client = northService({
    address: 'https://models.example', token: tokenHolder({ token: 'test-key' }), models,
    fetch: async () => new Response(html),
  });
  const failure = await client.complete(question).catch((error: unknown) => error);
  expect(failure).toMatchObject({ message: html, cause: html });
  expect(failure).not.toHaveProperty('code');
});

it('does not apply a retry directive to context overflow on 422', async () => {
  const fetch = vi.fn(async () => Response.json({
    error: { code: 'context_length_exceeded', message: 'Input exceeds the context window' },
  }, { status: 422, headers: { 'x-should-retry': 'true', 'retry-after': '0' } }));
  const client = openAiService({ base: 'https://models.example', key: 'test-key', models, fetch });
  await expect(client.complete(question)).rejects.toMatchObject({ code: 'toolong' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('retries 409 on a file upload within budget without throttling the model gate', async () => {
  const fetch = vi.fn(async () => new Response('The upload conflicts with another request', {
    status: 409, headers: { 'retry-after': '0' },
  }));
  const client = openAiService({ base: 'https://models.example', key: 'test-key', models, fetch, maxRetries: 2 });
  const throttle = vi.spyOn(modelGate, 'throttled');
  try {
    await expect(client.upload({ name: 'report.pdf', bytes: new TextEncoder().encode('%PDF-1.7') }))
      .rejects.toMatchObject({ code: 'unreachable', status: 409, cause: 'The upload conflicts with another request' });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(throttle).not.toHaveBeenCalled();
  } finally {
    throttle.mockRestore();
  }
});

it('a 5xx retry veto stops both the connector and the outer quiet retry', async () => {
  const fetch = vi.fn(async () => new Response('Do not try again', {
    status: 503, headers: { 'x-should-retry': 'false' },
  }));
  const client = openAiService({ base: 'https://models.example', key: 'test-key', models, fetch });
  await expect(retrier({ sleep: async () => undefined })(() => client.complete(question)))
    .rejects.toMatchObject({ status: 503, retryable: false, cause: 'Do not try again' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps a proxy page even when it is mislabeled as JSON', async () => {
  const html = '<html>Unexpected proxy page</html>';
  const fetch = vi.fn(async () => new Response(html, { headers: { 'content-type': 'application/json' } }));
  const client = claudeTestService({ fetch }, { key: 'test-key', models, maxRetries: 2 });
  await expect(client.complete(question)).rejects.toMatchObject({ message: html, cause: html });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not expose a credential echoed in a proxy page', async () => {
  const client = openAiService({
    base: 'https://models.example', key: 'test-key', models,
    fetch: async () => new Response('<html>Authorization: Bearer test-key</html>'),
  });
  const masked = '<html>Authorization: Bearer ***</html>';
  await expect(client.complete(question)).rejects.toMatchObject({ message: masked, cause: masked });
});

it('retains retryable headers when the SDK cannot read the optional refusal body', async () => {
  const fetch = vi.fn(async () => {
    const body = new ReadableStream({ start: (stream) => stream.error(new TypeError('proxy reset')) });
    return new Response(body, { status: 429, headers: { 'retry-after-ms': '1' } });
  });
  const client = claudeTestService({ fetch }, { key: 'test-key', models, maxRetries: 1 });
  await expect(client.complete(question)).rejects.toMatchObject({
    code: 'unreachable', status: 429, message: expect.stringContaining('proxy reset'),
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('gives a credential refusal priority over the SDK retry directive', async () => {
  const fetch = vi.fn(async () => new Response('Expired key', {
    status: 401, headers: { 'x-should-retry': 'true', 'retry-after-ms': '1' },
  }));
  const client = claudeTestService({ fetch }, { key: 'test-key', models, maxRetries: 1 });
  await expect(client.complete(question)).rejects.toMatchObject({ status: 401 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('passes retryable account-route refusals through with the provider text', async () => {
  const fetch = vi.fn(async () => Response.json({ error: { message: 'Temporarily unavailable' } }, {
    status: 422, headers: { 'x-should-retry': 'true', 'retry-after': '0' },
  }));
  const client = openAiService({
    base: 'https://models.example', key: 'test-key', models, fetch, route: 'chatgpt', maxRetries: 1,
  });
  await expect(client.complete(question)).rejects.toMatchObject({
    code: 'unreachable', status: 422, cause: 'Temporarily unavailable',
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps the transport cause when an account-route stream ends before the last event', async () => {
  const fetch = vi.fn(async () => {
    const broken = new ReadableStream({ start: (stream) => stream.error(new TypeError('stream disconnected')) });
    return new Response(broken);
  });
  const client = openAiService({
    base: 'https://models.example', key: 'test-key', models, fetch, route: 'chatgpt', maxRetries: 0,
  });
  await expect(client.complete(question)).rejects.toMatchObject({
    code: 'unreachable', cause: expect.stringContaining('stream disconnected'),
  });
});

it('keeps the HTTP diagnostics when an ordinary throttle exhausts its retries', async () => {
  const fetch = async () => Response.json({ error: { code: 'rate_limit_exceeded', message: 'Try again later' } }, {
    status: 429, headers: { 'retry-after': '0' },
  });
  const client = openAiService({ base: 'https://models.example', key: 'test-key', models, fetch, maxRetries: 0 });
  await expect(client.complete(question)).rejects.toMatchObject({
    code: 'unreachable', status: 429, providerCode: 'rate_limit_exceeded', retryAfterMs: 0, cause: 'Try again later',
  });
});
