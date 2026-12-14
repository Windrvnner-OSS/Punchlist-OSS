import { describe, expect, it } from 'vitest';
import { openAiService } from '../../src/backend/openai';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const respondWith = (body: unknown) => openAiService({
  base: 'https://models.example/v1/', key: 'k1', models: MODELS, maxRetries: 0, retryMs: 1,
  fetch: (async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })) as typeof fetch,
});
const ask = (body: unknown) => respondWith(body).complete({ model: 'fast', prompt: 'q' });

// Response object, `incomplete_details.reason` and `error.code` as listed in the OpenAI Responses reference
describe('OpenAI Responses statuses', () => {
  it('a max_output_tokens reply is cut off, with its text kept', async () => {
    await expect(ask({
      id: 'r', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'part' }] }],
    })).rejects.toMatchObject({ code: 'cutoff', text: 'part' });
  });

  it.each(['max_messages', 'steered', 'reasoning_deadline_exceeded'])('%s is named, not called a length cut-off', async (reason) => {
    await expect(ask({ id: 'r', status: 'incomplete', incomplete_details: { reason }, output: [] }))
      .rejects.toThrow(`(incomplete: ${reason})`);
  });

  it('a failed response keeps its error code and message', async () => {
    await expect(ask({ id: 'r', status: 'failed', error: { code: 'server_error', message: 'boom' } }))
      .rejects.toThrow('did not finish the reply (server_error): boom');
  });

  it.each(['queued', 'in_progress', 'cancelled'])('a %s response is not a finished reply', async (status) => {
    await expect(ask({ id: 'r', status, output: [] })).rejects.toThrow(`(status ${status})`);
  });
});
