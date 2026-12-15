// @vitest-environment node
// Decision: No error is thrown away. A refusal, a content filter or a cut-off keeps the provider's own reason word,
// text and detail objects in the thrown error, on every connector.
import { describe, expect, it } from 'vitest';
import { openAiService } from '../../src/backend/openai';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { claudeTestService } from './claudeTestService';
import { fakeApi } from './claudeStandIn';
import { answer, json, MODELS, withoutCleanup } from './northKit';
import { planServer } from './chatgptStandIn';

const openAi = (body: unknown, api: 'responses' | 'chat') => openAiService({
  base: 'https://models.example/v1/', key: 'k1', models: MODELS, maxRetries: 0, retryMs: 1, api,
  fetch: (async () => Response.json(body)) as typeof fetch,
});
const ask = (body: unknown, api: 'responses' | 'chat' = 'responses') =>
  openAi(body, api).complete({ model: 'fast', prompt: 'q' });
const message = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] });

describe('OpenAI Responses: the reason an incomplete reply gives', () => {
  it('a content_filter reply names its reason', async () => {
    await expect(ask({ id: 'r', status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] }))
      .rejects.toThrow(/declined to answer this \(incomplete: content_filter\)/);
  });

  it('a content_filter reply that also holds a refusal part keeps its text', async () => {
    const output = [{ type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }];
    await expect(ask({ id: 'r', status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output }))
      .rejects.toThrow(/declined to answer this \(incomplete: content_filter\): I cannot help with that\./);
  });

  it('a max_output_tokens cut-off names its reason', async () => {
    await expect(ask({
      id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [message('part')],
    })).rejects.toThrow(/cut off at \d+ tokens \(incomplete: max_output_tokens\)/);
  });
});

describe('OpenAI chat completions: the finish reason and what the provider adds to it', () => {
  const choice = (finish_reason: string, extra: object = {}) => ({
    id: 'c', choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason, ...extra }],
  });

  it('a content_filter finish names itself and keeps the choice\'s content_filter_results', async () => {
    const content_filter_results = { hate: { filtered: true, severity: 'high' } };
    await expect(ask(choice('content_filter', { content_filter_results }), 'chat')).rejects.toThrow(
      'declined to answer this (finish_reason: content_filter) '
      + '{"content_filter_results":{"hate":{"filtered":true,"severity":"high"}}}',
    );
  });

  it('a content_filter finish keeps the prompt_filter_results the reply carried beside its choice', async () => {
    const prompt_filter_results = [{ prompt_index: 0, content_filter_results: { jailbreak: { detected: true } } }];
    await expect(ask({ ...choice('content_filter'), prompt_filter_results }, 'chat'))
      .rejects.toThrow(/finish_reason: content_filter\).*"prompt_filter_results":\[\{"prompt_index":0/);
  });

  it('a refusal keeps its text and the finish reason that came with it', async () => {
    const body = choice('stop');
    Object.assign(body.choices[0].message, { refusal: 'I cannot help with that.' });
    await expect(ask(body, 'chat'))
      .rejects.toThrow(/declined to answer this \(finish_reason: stop\): I cannot help with that\./);
  });

  it('a length cut-off names its finish reason', async () => {
    await expect(ask(choice('length'), 'chat')).rejects.toThrow(/cut off at \d+ tokens \(finish_reason: length\)/);
  });

  it('a reply with no choices keeps the prompt_filter_results the provider sent', async () => {
    const prompt_filter_results = [{ prompt_index: 0, content_filter_results: { jailbreak: { filtered: true } } }];
    await expect(ask({ id: 'c', choices: [], prompt_filter_results }, 'chat')).rejects.toThrow(
      /sent no answer \(prompt_filter_results: \[\{"prompt_index":0,"content_filter_results":\{"jailbreak":/,
    );
  });
});

describe('Claude: the stop_reason of a reply that did not finish', () => {
  const stopped = (stop: string, stopDetails?: Record<string, unknown>) =>
    claudeTestService(fakeApi([{ stop, text: 'part', ...(stopDetails ? { stopDetails } : {}) }]))
      .complete({ model: 'fast', prompt: 'q' });

  it('a refusal without stop_details still names its stop_reason', async () => {
    await expect(stopped('refusal')).rejects.toThrow(/declined to answer this \(stop_reason: refusal\)$/);
  });

  it('a refusal with stop_details names both', async () => {
    await expect(stopped('refusal', { type: 'refusal', category: 'cyber' }))
      .rejects.toThrow(/declined to answer this \(stop_reason: refusal\) \{"type":"refusal","category":"cyber"\}/);
  });

  it.each(['max_tokens', 'model_context_window_exceeded'])('a %s cut-off names its stop_reason', async (stop) => {
    await expect(stopped(stop)).rejects.toThrow(new RegExp(`cut off at .*\\(stop_reason: ${stop}\\)`));
  });
});

describe('North: a reply cut off at MAX_TOKENS', () => {
  const north = (reply: unknown) => northService({
    address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
    fetch: withoutCleanup((async () => (reply === undefined ? answer() : json(reply))) as typeof fetch),
    sleep: async () => {}, pollMs: 1,
  });

  it('keeps the error object the reply carried, as every other unfinished chat does', async () => {
    const reply = {
      conversation_id: 'conv_1', finish_reason: 'MAX_TOKENS', messages: [],
      error: { error_code: 'internal_error', message: 'it broke', context: { step: 3 } },
    };
    await expect(north(reply).complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(
      /cut off at its length limit \(MAX_TOKENS internal_error: it broke \(context: \{"step":3\}\)\)/,
    );
  });

  it('names MAX_TOKENS when the reply carried no error object', async () => {
    const reply = { conversation_id: 'conv_1', finish_reason: 'MAX_TOKENS', messages: [] };
    await expect(north(reply).complete({ model: 'fast', prompt: 'q' }))
      .rejects.toThrow(/cut off at its length limit \(MAX_TOKENS\)/);
  });
});

describe('the ChatGPT route: a response.failed ending', () => {
  const failedWith = (code: string) => openAiService({
    base: 'https://plan.example.test/v1', key: tokenHolder({ token: 'plan-token', details: { kind: 'sso' } }),
    models: MODELS, fetch: planServer([{ failed: 'it broke', code }]).fetch, route: 'chatgpt', maxRetries: 0,
    retryMs: 1,
  }).complete({ model: 'fast', prompt: 'q' });

  it.each(['server_error', 'ServerError503', 'rate-limit.exceeded'])('keeps the code %s as sent', async (code) => {
    await expect(failedWith(code)).rejects.toThrow(`did not finish the reply (${code}): it broke`);
  });
});

describe('a failed HTTP call keeps the whole body the provider sent', () => {
  it('an Azure content_filter 400 keeps its innererror in the error\'s cause', async () => {
    const body = { error: {
      code: 'content_filter', message: 'The prompt was filtered.', innererror: {
        code: 'ResponsibleAIPolicyViolation', content_filter_result: { jailbreak: { filtered: true, detected: true } },
      },
    } };
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, maxRetries: 0, retryMs: 1, api: 'chat',
      fetch: (async () => Response.json(body, { status: 400 })) as typeof fetch,
    });
    const error = await service.complete({ model: 'fast', prompt: 'q' }).catch((e: unknown) => e);
    expect(String((error as Error).cause)).toContain('"content_filter_result":{"jailbreak":{"filtered":true');
  });

  it('a North error keeps its error_type, request_id, trace_id and details', async () => {
    const body = {
      error_type: 'invalid_request_error', error_code: 'VALIDATION_ERROR', message: 'bad input',
      request_id: 'req_7', trace_id: 'trace_9', status_code: 400, is_retryable: false,
      details: { field_errors: [{ field: 'model', message: 'unknown' }] },
    };
    const north = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
      fetch: withoutCleanup((async () => json(body, 400)) as typeof fetch), sleep: async () => {}, pollMs: 1,
    });
    await expect(north.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(
      'said 400 VALIDATION_ERROR: bad input (error_type: invalid_request_error, request_id: req_7, '
      + 'trace_id: trace_9, details: {"field_errors":[{"field":"model","message":"unknown"}]})',
    );
  });
});

describe('the ChatGPT route: a streamed `error` event', () => {
  it('keeps its code and message instead of ending as a stream with no answer', async () => {
    const service = openAiService({
      base: 'https://plan.example.test/v1', key: tokenHolder({ token: 'plan-token', details: { kind: 'sso' } }),
      models: MODELS, fetch: planServer([{ errorEvent: { code: 'ServerError503', message: 'it broke' } }]).fetch,
      route: 'chatgpt', maxRetries: 0, retryMs: 1,
    });
    await expect(service.complete({ model: 'fast', prompt: 'q' }))
      .rejects.toThrow('did not finish the reply (ServerError503): it broke');
  });
});

describe('the ChatGPT route: a streamed `error` event on a connection the service leaves open', () => {
  it('ends the call with its code and message, without waiting for the stream to close', async () => {
    const wire = 'event: error\ndata: {"type":"error","code":"ServerError503","message":"it broke"}\n\n';
    const open: typeof fetch = async () => new Response(new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(wire));
      },
    }), { status: 200 });
    const service = openAiService({
      base: 'https://plan.example.test/v1', key: tokenHolder({ token: 'plan-token', details: { kind: 'sso' } }),
      models: MODELS, fetch: open, route: 'chatgpt', timeoutMs: 5_000, maxRetries: 0, retryMs: 1,
    });
    await expect(service.complete({ model: 'fast', prompt: 'q' }))
      .rejects.toThrow('did not finish the reply (ServerError503): it broke');
  }, 5_000);
});
