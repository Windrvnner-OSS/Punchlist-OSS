// @vitest-environment node
// #2009: a stop ends a Claude call while the SDK sleeps between its own attempts, not after the sleep.
import { describe, expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { tokenHolder, withStopSignal } from '../../src/backend/signInToken';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };

const question = { model: 'fast', prompt: 'q' } as const;

/** A service that answers 429 and asks for a 30 second wait, so the SDK sleeps before its next attempt. */
function busyFetch() {
  const seen = { calls: 0 };
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    // like a real fetch: a stopped signal refuses the request before it is sent
    if (init?.signal?.aborted) throw init.signal.reason;
    seen.calls++;
    return Response.json(
      { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
      { status: 429, headers: { 'retry-after': '30' } },
    );
  }) as typeof globalThis.fetch;
  return { seen, fetch };
}

describe('a stop during the SDK backoff', () => {
  it('ends the call at once as unreachable and sends no second attempt', async () => {
    const { seen, fetch } = busyFetch();
    const stop = new AbortController();
    const started = Date.now();
    const service = claudeService({ key: 'k', models: claudeTiers, fetch });
    const call = withStopSignal(stop.signal, () => service.complete(question));
    const outcome = expect(call).rejects.toMatchObject({ code: 'unreachable' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen.calls).toBe(1);
    stop.abort(new Error('the request was closed'));
    await outcome;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen.calls).toBe(1);
  });

  it('keeps the abort reason in the error', async () => {
    const { fetch } = busyFetch();
    const stop = new AbortController();
    const service = claudeService({ key: 'k', models: claudeTiers, fetch });
    const call = withStopSignal(stop.signal, () => service.complete(question));
    await new Promise((resolve) => setTimeout(resolve, 50));
    stop.abort(new Error('the request was closed'));
    await expect(call).rejects.toThrow(/the request was closed/);
  });
});

// The other connectors wait with the stop-aware sleep, so a stop during their busy wait ends the call as well.
const others = {
  north: (fetch: typeof globalThis.fetch) => northService({
    address: 'https://north.example.com', token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: MODELS,
    fetch,
  }),
  openai: (fetch: typeof globalThis.fetch) => openAiService({
    base: 'https://models.example/v1', key: 'k1', models: MODELS, fetch, maxRetries: 2, retryMs: 30_000,
  }),
  bedrock: (fetch: typeof globalThis.fetch) => cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
    key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: MODELS, fetch, retryMs: 30_000,
  }),
};

describe.each(Object.entries(others))('a stop during the %s connector busy wait', (_name, connect) => {
  it('ends the call at once as unreachable and sends no second attempt', async () => {
    const { seen, fetch } = busyFetch();
    const stop = new AbortController();
    const started = Date.now();
    const call = withStopSignal(stop.signal, () => connect(fetch).complete(question));
    const outcome = expect(call).rejects.toMatchObject({ code: 'unreachable' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen.calls).toBe(1);
    stop.abort(new Error('the request was closed'));
    await outcome;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen.calls).toBe(1);
  });
});
