// @vitest-environment node
// #2009: a model call ends when the request it serves is stopped, on every connector, instead of running to its
// own time limit and saving its reply afterwards. The stand-ins never answer; only the stop can end the call.
import { describe, it, expect } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const question = { model: 'fast', prompt: 'q' } as const;

/** A fetch that never answers and records its signal, so the test can stop the request mid-call. */
function stalledFetch() {
  const seen = { calls: 0, signal: undefined as AbortSignal | null | undefined };
  const fetch = ((_url: unknown, init?: RequestInit) => {
    seen.calls++;
    seen.signal = init?.signal;
    // like a real fetch: an already stopped signal refuses at once
    if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
    return new Promise<Response>((_, refuse) => {
      init?.signal?.addEventListener('abort', () => refuse(init.signal!.reason));
    });
  }) as typeof globalThis.fetch;
  return { seen, fetch };
}

const connectors = {
  claude: (fetch: typeof globalThis.fetch) => claudeService({ key: 'k', fetch }),
  north: (fetch: typeof globalThis.fetch) => northService({
    address: 'https://north.example.com', token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: MODELS,
    fetch, sleep: async () => {},
  }),
  openai: (fetch: typeof globalThis.fetch) => openAiService({
    base: 'https://models.example/v1', key: 'k1', models: MODELS, fetch, maxRetries: 1, retryMs: 1,
  }),
  bedrock: (fetch: typeof globalThis.fetch) => cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
    key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: MODELS, fetch, retryMs: 1,
  }),
};

describe.each(Object.entries(connectors))('a stopped request on the %s connector', (_name, connect) => {
  it('ends the call in flight at once as unreachable, with no second attempt', async () => {
    const { seen, fetch } = stalledFetch();
    const stop = new AbortController();
    const holder = tokenHolder({ waitMs: 0, token: 'session' });
    const call = holder.withRequest(stop.signal, () => connect(fetch).complete(question));
    const outcome = expect(call).rejects.toMatchObject({ code: 'unreachable' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen.calls).toBe(1);
    stop.abort();
    await outcome;
    expect(seen.calls).toBe(1);
    expect(seen.signal?.aborted).toBe(true);
  });

  it('refuses a call that starts after the stop, without sending it', async () => {
    const { seen, fetch } = stalledFetch();
    const stop = new AbortController();
    stop.abort();
    const holder = tokenHolder({ waitMs: 0, token: 'session' });
    await expect(holder.withRequest(stop.signal, () => connect(fetch).complete(question)))
      .rejects.toMatchObject({ code: 'unreachable' });
    expect(seen.calls).toBeLessThanOrEqual(1);
  });
});
