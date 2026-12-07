// @vitest-environment node
// The cloud Claude connector uses one request budget for busy replies and drops (#1110).
import { describe, it, expect } from 'vitest';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { tokenHolder } from '../../src/backend/signInToken';
import { verifyBedrockSignature } from './bedrockSignature';
import { DROP_PHASES, dropReply, failedBody } from './fixtures/transportFailure';

const MODELS = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };

describe('the cloud Claude connector when the service stays busy', () => {
  it.each([{ provider: 'bedrock', region: 'us-east-1' } as const, { provider: 'vertex' } as const])(
    'makes 3 requests ($provider), then reports the service unreachable', async (route) => {
      let requests = 0;
      const busy = (async () => {
        requests++;
        return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
      }) as typeof fetch;
      const service = cloudClaudeService({
        route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
        models: MODELS, fetch: busy, retryMs: 1,
      });
      await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
      expect(requests).toBe(3);
    });
});

describe.each([{ provider: 'bedrock', region: 'us-east-1' } as const, { provider: 'vertex' } as const])(
  'the cloud Claude $provider route', (route) => {
    const service = (fetch: typeof globalThis.fetch) => cloudClaudeService({
      route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
      models: MODELS, fetch, retryMs: 1,
    });
    const complete = (fetch: typeof globalThis.fetch) => service(fetch).complete({ model: 'fast', prompt: 'q' });
    const answer = () => Response.json({
      content: [{ type: 'text', text: 'second answer' }], usage: { input_tokens: 11, output_tokens: 2 },
    });

    it.each(DROP_PHASES)('retries an inference request whose reply drops %s', async (phase) => {
      let attempts = 0;
      await expect(complete(async () => ++attempts === 1 ? dropReply(phase, answer()) : answer()))
        .resolves.toBe('second answer');
      expect(attempts).toBe(2);
    });

    it('uses the same retry budget for a busy reply and two drops', async () => {
      let attempts = 0;
      await expect(complete(async () => {
        if (++attempts === 1) return new Response(null, { status: 408, headers: { 'retry-after': '0' } });
        return dropReply('in the body', answer());
      })).rejects.toMatchObject({ code: 'unreachable' });
      expect(attempts).toBe(3);
    });

    it('does not retry a response body timeout', async () => {
      let attempts = 0;
      await expect(complete(async () => {
        attempts++;
        const timeout = new TypeError('terminated', { cause: { code: 'UND_ERR_BODY_TIMEOUT' } });
        return failedBody(timeout, answer());
      })).rejects.toMatchObject({ code: 'unreachable' });
      expect(attempts).toBe(1);
    });
  },
);
it.each(['bedrock', 'vertex'] as const)('keeps the %s sign-in when a model is forbidden', async (provider) => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const route = provider === 'bedrock' ? { provider, region: 'us-west-2' } as const : { provider };
  const fetcher: typeof fetch = async () => provider === 'bedrock'
    ? Response.json({ message: 'Permission denied for an ExpiredTokenException audit rule' }, {
      status: 403, headers: { 'x-amzn-errortype': 'AccessDeniedException' },
    })
    : Response.json({
      error: { code: 403, status: 'PERMISSION_DENIED', message: 'Permission denied for the API_KEY_INVALID log' },
    }, { status: 403 });
  const service = cloudClaudeService({ route, address: 'https://cloud.example', key, models: MODELS, fetch: fetcher });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ status: 403 });
  expect(key.signedIn()).toBe(true);
});

it('keeps what the service said with the status of a refused request (Decision: a failure keeps its reason)', async () => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const fetcher: typeof fetch = async () => Response.json({ message: 'The model is not enabled in this region' }, { status: 400 });
  const service = cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-west-2' }, address: 'https://cloud.example', key, models: MODELS, fetch: fetcher,
  });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(
    /said 400: .*The model is not enabled in this region/,
  );
});

it.each(['bedrock', 'vertex'] as const)('uses the %s SSO wire auth and reads model usage', async (provider) => {
  const role = { accessKeyId: 'fixture-role', secretAccessKey: 'fixture-secret', sessionToken: 'fixture-session' };
  const token = provider === 'bedrock' ? JSON.stringify(role) : 'fixture-access';
  const key = tokenHolder({ token, details: { kind: 'sso' }, waitMs: 0 });
  const route = provider === 'bedrock' ? { provider, region: 'us-west-2' } as const : { provider };
  const fetcher: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    if (provider === 'bedrock') {
      await verifyBedrockSignature(request, role.secretAccessKey);
      expect(request.headers.get('x-amz-security-token')).toBe('fixture-session');
    } else {
      expect(request.headers.get('authorization')).toBe('Bearer fixture-access');
      expect(request.headers.has('x-goog-api-key')).toBe(false);
    }
    return Response.json({
      content: [{ type: 'text', text: 'reply' }], stop_reason: 'end_turn',
      usage: { input_tokens: 11, output_tokens: 13, cache_read_input_tokens: 17, cache_creation_input_tokens: 19 },
    });
  };
  const origin = provider === 'bedrock'
    ? 'https://bedrock-runtime.us-west-2.amazonaws.com'
    : 'https://us-east5-aiplatform.googleapis.com/v1/projects/fixture/locations/us-east5/publishers/anthropic/models';
  const service = cloudClaudeService({ route, address: origin, key, models: MODELS, fetch: fetcher });
  await expect(service.converse!({ model: 'fast', prompt: 'q' })).resolves.toMatchObject({
    text: 'reply', tokens: 60,
  });
  expect(service.use).toMatchObject({ input: 47, output: 13 });
});

it.each([
  'ExpiredTokenException', 'UnrecognizedClientException', 'InvalidClientTokenId',
  'InvalidSignatureException', 'IncompleteSignature', 'IncompleteSignatureException',
  'MissingAuthenticationToken', 'MissingAuthenticationTokenException',
])('clears the Bedrock credential on a 403 %s', async (code) => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const fetcher: typeof fetch = async () => Response.json({ message: 'Authentication failed' }, {
    status: 403, headers: { 'x-amzn-errortype': code },
  });
  const service = cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-west-2' },
    address: 'https://bedrock-runtime.us-west-2.amazonaws.com', key, models: MODELS, fetch: fetcher,
  });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ signedOut: true });
  expect(key.signedIn()).toBe(false);
});

it('clears the Bedrock credential on a structured 403 without an error type header', async () => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const fetcher: typeof fetch = async () => Response.json({ __type: 'com.amazonaws#ExpiredTokenException' }, {
    status: 403,
  });
  const service = cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-west-2' },
    address: 'https://bedrock-runtime.us-west-2.amazonaws.com', key, models: MODELS, fetch: fetcher,
  });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ signedOut: true });
  expect(key.signedIn()).toBe(false);
});

it.each(['bedrock', 'vertex'] as const)('retries %s before send, then classifies context refusal', async (provider) => {
  const route = provider === 'bedrock' ? { provider, region: 'us-west-2' } as const : { provider };
  let attempts = 0;
  const fetcher: typeof fetch = async () => {
    attempts++;
    if (attempts <= 2) {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }
    const message = 'The prompt is too long for the context window';
    return Response.json(provider === 'bedrock' ? { message } : {
      error: { code: 400, status: 'INVALID_ARGUMENT', message },
    }, { status: 400 });
  };
  const service = cloudClaudeService({
    route, address: 'https://cloud.example', key: tokenHolder({ token: 'fixture-key', waitMs: 0 }),
    models: MODELS, fetch: fetcher, retryMs: 1,
  });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({
    code: 'toolong', status: 400,
  });
  expect(attempts).toBe(3);
});

it.each([
  [401, { status: 'UNAUTHENTICATED' }],
  [403, { status: 'UNAUTHENTICATED' }],
  [400, { status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] }],
] as const)('clears the Vertex credential on an authentication failure (%s)', async (status, error) => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const fetcher: typeof fetch = async () => Response.json({ error: { code: status, ...error } }, { status });
  const service = cloudClaudeService({
    route: { provider: 'vertex' }, address: 'https://cloud.example', key, models: MODELS, fetch: fetcher,
  });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ signedOut: true });
  expect(key.signedIn()).toBe(false);
});

it('keeps the Bedrock credential for a NotAuthorized permission response on 401', async () => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const fetcher: typeof fetch = async () => Response.json({ __type: 'com.amazonaws#NotAuthorized' }, { status: 401 });
  const service = cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-west-2' },
    address: 'https://bedrock-runtime.us-west-2.amazonaws.com', key, models: MODELS, fetch: fetcher,
  });
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ status: 401 });
  expect(key.signedIn()).toBe(true);
});
