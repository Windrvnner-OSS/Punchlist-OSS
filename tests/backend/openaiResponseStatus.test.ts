import { describe, expect, it } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { openAiService } from '../../src/backend/openai';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const respondWith = (body: unknown) => openAiService({
  base: 'https://models.example/v1/', key: 'k1', models: MODELS, maxRetries: 0, retryMs: 1,
  fetch: (async () => Response.json(body)) as typeof fetch,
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

  it.each(['max_messages', 'steered', 'reasoning_deadline_exceeded'])(
    '%s is named, not called a length cut-off', async (reason) => {
      await expect(ask({ id: 'r', status: 'incomplete', incomplete_details: { reason }, output: [] }))
        .rejects.toThrow(`(incomplete: ${reason})`);
    },
  );

  it('a failed response keeps its error code and message', async () => {
    await expect(ask({ id: 'r', status: 'failed', error: { code: 'server_error', message: 'boom' } }))
      .rejects.toThrow('did not finish the reply (server_error): boom');
  });

  it.each(['queued', 'in_progress', 'cancelled'])('a %s response is not a finished reply', async (status) => {
    await expect(ask({ id: 'r', status, output: [] })).rejects.toThrow(`(status ${status})`);
  });
});

// Retrieve a response: a failed lookup is noted with the provider and the model of the turn that asked for it
describe('OpenAI response lookup notes', () => {
  it('names the provider and model when the lookup of a stored response fails', async () => {
    const calls: string[] = [];
    const lookup = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init?.method ?? 'GET');
      if (calls.length === 1) return Response.json({ id: 'r1', status: 'completed', output: [] });
      if (init?.method === 'POST') return Response.json({ error: { message: 'bad turn' } }, { status: 400 });
      return Response.json({ error: { message: 'stored response missing' } }, { status: 404 });
    }) as typeof fetch;
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, maxRetries: 0, retryMs: 1, fetch: lookup,
    });
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    try {
      const first = await service.converse!({ model: 'standard', prompt: 'q' });
      await expect(service.converse!({ model: 'standard', prompt: 'q', conversation: first.conversation }))
        .rejects.toMatchObject({ code: 'gone' });
    } finally {
      installErrorNotes(undefined);
    }
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^openai \(mid-model\): /);
    expect(notes[0]).toContain('stored response missing');
  });
});
