// @vitest-environment node
// The cloud Claude connector uses one request budget for busy replies and drops (#1110).
import { describe, it, expect } from 'vitest';
import { errorText } from '../../src/domain/result';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { runMemoryConversation } from '../../src/backend/memoryLoop';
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
describe('a Bedrock subscription that is still being created', () => {
  const route = { provider: 'bedrock', region: 'us-east-1' } as const;
  const pending = () => Response.json({ message: 'Your subscription is still being processed' }, {
    status: 403, headers: { 'x-amzn-errortype': 'MPAgreementBeingCreated' },
  });
  const answer = () => Response.json({
    content: [{ type: 'text', text: 'second answer' }], usage: { input_tokens: 11, output_tokens: 2 },
  });
  const setUp = (fetch: typeof globalThis.fetch) => {
    const waits: number[] = [];
    const service = cloudClaudeService({
      route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
      models: MODELS, fetch, retryMs: 1, sleep: async (ms) => { waits.push(ms); },
    });
    return { waits, ask: () => service.complete({ model: 'fast', prompt: 'q' }) };
  };

  it('is asked again after 15 minutes, and the answer then comes', async () => {
    let requests = 0;
    const { waits, ask } = setUp((async () => (++requests === 1 ? pending() : answer())) as typeof fetch);
    expect(await ask()).toBe('second answer');
    expect(waits).toEqual([900_000]);
    expect(requests).toBe(2);
  });

  it('is reported unreachable, with the error type kept, once the tries are used', async () => {
    let requests = 0;
    const { ask } = setUp((async () => { requests++; return pending(); }) as typeof fetch);
    await expect(ask()).rejects.toMatchObject({ code: 'unreachable' });
    expect(requests).toBe(3);
  });

  it('does not ask again for an ordinary permission denial', async () => {
    let requests = 0;
    const denied = (async () => {
      requests++;
      return Response.json({ message: 'no' }, {
        status: 403, headers: { 'x-amzn-errortype': 'AccessDeniedException' },
      });
    }) as typeof fetch;
    await expect(setUp(denied).ask()).rejects.toMatchObject({ status: 403 });
    expect(requests).toBe(1);
  });
});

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

it('keeps what the service said with the status of a refused request', async () => {
  const key = tokenHolder({ token: 'fixture-key', waitMs: 0 });
  const fetcher: typeof fetch = async () => Response.json(
    { message: 'The model is not enabled in this region' }, { status: 400 },
  );
  const service = cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-west-2' }, address: 'https://cloud.example', key, models: MODELS,
    fetch: fetcher,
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

describe('the cloud Claude connector keeps what went wrong (Decision: No error is thrown away)', () => {
  const route = { provider: 'bedrock', region: 'us-east-1' } as const;
  const serviceOver = (fetch: typeof globalThis.fetch) => cloudClaudeService({
    route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-secret-token' }),
    models: MODELS, fetch, retryMs: 1,
  });
  const failsWith = (fetch: typeof globalThis.fetch) =>
    serviceOver(fetch).complete({ model: 'fast', prompt: 'q' }).then(() => '', errorText);

  it('removes the sign-in token from a body that echoes the request back', async () => {
    const echo = { message: 'bad Authorization a-secret-token' };
    const said = await failsWith(async () => Response.json(echo, { status: 400 }));
    expect(said).toContain('bad Authorization ***');
    expect(said).not.toContain('a-secret-token');
  });

  it('keeps the transport error of a request that never got an answer', async () => {
    const said = await failsWith(async () => { throw new TypeError('connect ECONNREFUSED 10.1.2.3:443'); });
    expect(said).toContain('ECONNREFUSED 10.1.2.3:443');
  });

  it('keeps the Bedrock error type of a refusal whose body was not read', async () => {
    const said = await failsWith(async () => new Response('{}', {
      status: 403, headers: { 'x-amzn-errortype': 'ThrottlingAccessDenied' },
    }));
    expect(said).toContain('ThrottlingAccessDenied');
  });

  it('keeps the words of the last busy answer once the retries run out', async () => {
    const said = await failsWith(async () => new Response('Too many requests for this key', {
      status: 429, headers: { 'retry-after': '0' },
    }));
    expect(said).toContain('HTTP 429: Too many requests for this key');
  });

  it('removes every value of a signed-in role, such as its session token, from what a service echoes', async () => {
    const role = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'a-secret-key', sessionToken: 'a-session-token' };
    const key = tokenHolder({ token: JSON.stringify(role), details: { kind: 'sso' }, waitMs: 100 });
    const echo = { message: 'denied x-amz-security-token a-session-token for AKIDEXAMPLE' };
    const service = cloudClaudeService({
      route, address: 'https://cloud.example/models', key, models: MODELS, retryMs: 1,
      fetch: async () => Response.json(echo, { status: 400 }),
    });
    const said = await service.complete({ model: 'fast', prompt: 'q' }).then(() => '', errorText);
    expect(said).toContain('denied x-amz-security-token *** for ***');
    expect(said).not.toMatch(/a-session-token|AKIDEXAMPLE/);
  });

  it('keeps the transport error of the last dropped attempt, through its own cause', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const dropped = () => new TypeError('fetch failed', { cause: reset });
    let attempts = 0;
    const said = await failsWith(async () => { attempts++; throw dropped(); });
    expect(attempts).toBeGreaterThan(0);
    expect(said).toContain('fetch failed: read ECONNRESET');
  });

  it('says why the text of a refusal could not be read', async () => {
    const broken = new ReadableStream({ start: (controller) => controller.error(new Error('stream reset mid-body')) });
    const said = await failsWith(async () => new Response(broken, { status: 403 }));
    expect(said).toContain('its text could not be read: stream reset mid-body');
  });

  it('masks a whole credential value even when it contains another value of the role', async () => {
    const role = { accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'SESSION-AKID-SECRET' };
    const key = tokenHolder({ token: JSON.stringify(role), details: { kind: 'sso' }, waitMs: 100 });
    const service = cloudClaudeService({
      route, address: 'https://cloud.example/models', key, models: MODELS, retryMs: 1,
      fetch: async () => Response.json({ message: 'echo SESSION-AKID-SECRET' }, { status: 400 }),
    });
    const said = await service.complete({ model: 'fast', prompt: 'q' }).then(() => '', errorText);
    expect(said).toContain('echo ***');
    expect(said).not.toMatch(/SESSION|AKID|SECRET/);
  });

  it('keeps the whole cause chain of a refusal body and of a busy body that fail to read', async () => {
    const broken = () => new ReadableStream({
      start: (controller) => controller.error(new TypeError('body broke', { cause: new Error('read ECONNRESET') })),
    });
    const refusal = await failsWith(async () => new Response(broken(), { status: 403 }));
    expect(refusal).toContain('body broke: read ECONNRESET');
    const busyReply = () => new Response(broken(), { status: 429, headers: { 'retry-after': '0' } });
    const busyBody = await failsWith(async () => busyReply());
    expect(busyBody).toContain('body broke: read ECONNRESET');
  });

  it('masks credential values that overlap, so no part of one is left showing', async () => {
    const role = { accessKeyId: 'abc', secretAccessKey: 'bcdef', sessionToken: 'def' };
    const key = tokenHolder({ token: JSON.stringify(role), details: { kind: 'sso' }, waitMs: 100 });
    const service = cloudClaudeService({
      route, address: 'https://cloud.example/models', key, models: MODELS, retryMs: 1,
      fetch: async () => Response.json({ message: 'echo abcdef and xabc' }, { status: 400 }),
    });
    const said = await service.complete({ model: 'fast', prompt: 'q' }).then(() => '', errorText);
    expect(said).toContain('echo *** and x***');
  });

  it('keeps the status and code when the cause of a body-read failure has no text form', async () => {
    const stream = () => new ReadableStream({
      start: (controller) => controller.error(new Error('body read failed', { cause: Object.create(null) })),
    });
    const reply = () => new Response(stream(), { status: 429, headers: { 'retry-after': '0' } });
    const service = serviceOver(async () => reply());
    const failed = await service.complete({ model: 'fast', prompt: 'q' }).catch((e: Error) => e);
    expect(failed).toMatchObject({ code: 'unreachable' });
    expect(errorText(failed)).toContain('body read failed');
  });
});

it.each(['bedrock', 'vertex'] as const)('sends the native memory tool through the %s transport', async (provider) => {
  const role = { accessKeyId: 'fixture-role', secretAccessKey: 'fixture-secret', sessionToken: 'fixture-session' };
  const token = provider === 'bedrock' ? JSON.stringify(role) : 'fixture-access';
  const key = tokenHolder({ token, details: { kind: 'sso' }, waitMs: 0 });
  const route = provider === 'bedrock' ? { provider, region: 'us-west-2' } as const : { provider };
  const address = provider === 'bedrock'
    ? 'https://bedrock-runtime.us-west-2.amazonaws.com'
    : 'https://us-east5-aiplatform.googleapis.com/v1/projects/fixture/locations/us-east5/publishers/anthropic/models';
  const model = provider === 'bedrock'
    ? 'global.anthropic.claude-sonnet-4-5-20250929-v1:0'
    : 'claude-sonnet-4-5@20250929';
  const bodies: { anthropic_beta?: string[]; tools: unknown; messages: { role: string; content: unknown }[] }[] = [];
  const assistantContent = [
    { type: 'thinking', thinking: '', signature: 'fixture-signature' },
    {
      type: 'tool_use', id: 'toolu_memory', name: 'memory',
      input: { command: 'view', path: '/memories/missing' },
    },
  ];
  const service = cloudClaudeService({
    route, address, key, models: { ...MODELS, standard: model },
    fetch: async (url, init) => {
      const request = new Request(url, init);
      expect(decodeURIComponent(new URL(request.url).pathname)).toContain(model);
      expect(request.headers.get('anthropic-beta')).toBeNull();
      if (provider === 'bedrock') await verifyBedrockSignature(request, role.secretAccessKey);
      else expect(request.headers.get('authorization')).toBe('Bearer fixture-access');
      bodies.push(await request.json());
      return Response.json(bodies.length === 1
        ? { content: assistantContent, stop_reason: 'tool_use' }
        : { content: [{ type: 'text', text: 'Final answer.' }], stop_reason: 'end_turn' });
    },
  });
  const { result } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Look in memory.', tool,
  }));
  expect(result.text).toBe('Final answer.');
  expect(bodies).toHaveLength(2);
  for (const body of bodies) {
    expect(body.tools).toEqual([{ type: 'memory_20250818', name: 'memory' }]);
    expect(body.anthropic_beta).toEqual(provider === 'bedrock' ? ['context-management-2025-06-27'] : undefined);
  }
  expect(bodies[1].messages.at(-2)).toEqual({ role: 'assistant', content: assistantContent });
  expect(bodies[1].messages.at(-1)).toEqual({
    role: 'user', content: [{
      type: 'tool_result', tool_use_id: 'toolu_memory', is_error: true, content: expect.stringContaining('missing'),
    }],
  });
});

describe('cloud Claude structured replies', () => {
  const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  const format = { type: 'json_schema', schema: { ...schema, additionalProperties: false } };

  async function sentConfig(
    route: Parameters<typeof cloudClaudeService>[0]['route'],
    options: Partial<Parameters<typeof cloudClaudeService>[0]> = {},
  ) {
    let body: { output_config?: unknown } = {};
    const service = cloudClaudeService({
      route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
      models: MODELS,
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return Response.json({ content: [{ type: 'text', text: '{"text":"a"}' }] });
      },
      ...options,
    });
    await service.complete({ model: 'fast', prompt: 'q', schema });
    return body.output_config;
  }

  const bedrock = { provider: 'bedrock', region: 'us-east-1' } as const;
  const vertex = { provider: 'vertex' } as const;
  const onBedrock = (fast: string) => ({ models: { ...MODELS, fast } });

  // each model's Bedrock model card (src/backend/bedrockStructuredOutput.ts): Structured outputs supported on
  // bedrock-runtime and on Invoke; a regional prefix, a release date and a revision do not change the model
  it.each([
    'anthropic.claude-sonnet-5-5', 'us.anthropic.claude-sonnet-5-5-v1:0', 'eu.anthropic.claude-opus-4-5-20251101-v1:0',
    'anthropic.claude-opus-4-7', 'us.anthropic.claude-haiku-4-5-20251001-v1:0', 'anthropic.claude-fable-5-2',
  ])('sends the closed schema to Bedrock for %s', async (fast) => {
    expect(await sentConfig(bedrock, onBedrock(fast))).toEqual({ format });
  });

  it.each([
    'anthropic.claude-v2', 'anthropic.claude-sonnet-4-20250514-v1:0', 'anthropic.claude-opus-4-1-20250805-v1:0',
  ])(
    'sends no format to Bedrock for %s, whose model card does not list structured outputs', async (fast) => {
      expect(await sentConfig(bedrock, onBedrock(fast))).toBeUndefined();
    },
  );

  it('keeps Bedrock effort beside the format', async () => {
    const options = { ...onBedrock('anthropic.claude-sonnet-5-5'), efforts: { fast: 'low' } };
    expect(await sentConfig(bedrock, options)).toEqual({ effort: 'low', format });
  });

  // vercel/ai sends native output on Vertex AI only on an opt-in (google-vertex-anthropic-provider.ts:305-308), and
  // the one-model-setting decision allows no Vertex-only setting, so Vertex AI keeps the prompt-only path
  it.each(['claude-opus-4-7', 'claude-sonnet-5-5'])('sends no format to Vertex for %s, keeps effort', async (fast) => {
    const models = { ...MODELS, fast };
    expect(await sentConfig(vertex, { models, efforts: { fast: 'low' } })).toEqual({ effort: 'low' });
    expect(await sentConfig(vertex, { models })).toBeUndefined();
  });
});
