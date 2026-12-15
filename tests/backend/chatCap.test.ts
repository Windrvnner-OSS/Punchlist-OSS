// @vitest-environment node
// The reply cap of a chat-completions call is named the way the route's server reads it.
import { describe, expect, it } from 'vitest';
import { openAiService } from '../../src/backend/openai';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };

/** the body a chat-completions call sends on a route */
async function chatBody(route: 'azure' | 'gateway' | undefined) {
  const sent: Record<string, unknown>[] = [];
  const service = openAiService({
    base: 'https://models.example/v1/', key: 'k1', models: MODELS, api: 'chat', ...(route ? { route } : {}),
    maxRetries: 0, retryMs: 1,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      const choice = { finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } };
      return Response.json({ id: 'c1', choices: [choice] });
    }) as typeof fetch,
  });
  await service.complete({ model: 'fast', prompt: 'q' });
  return sent[0];
}

// OpenAI's reference names `max_completion_tokens` and deprecates `max_tokens`; Azure's v1 reference follows it.
// Generic OpenAI-compatible servers read `max_tokens`: Ollama reads no other name (openai/openai.go MaxTokens), and
// LiteLLM's generic route renames the first to the second (llms/openai_like/chat/transformation.py).
describe('the reply cap on chat completions', () => {
  it.each([[undefined], ['azure'] as const])('is max_completion_tokens on route %s', async (route) => {
    const body = await chatBody(route as 'azure' | undefined);
    expect(body.max_completion_tokens).toBe(32000);
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('is max_tokens on a gateway, which Ollama and most compatible servers read', async () => {
    const body = await chatBody('gateway');
    expect(body.max_tokens).toBe(32000);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});
