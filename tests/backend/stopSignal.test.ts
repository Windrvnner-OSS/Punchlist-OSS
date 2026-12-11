// @vitest-environment node
// #2009: a model call ends when the request it serves is stopped, on every connector, instead of running to its
// own time limit and saving its reply afterwards. The stand-ins never answer; only the stop can end the call.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { hostModelOptions } from '../../src/host/hostModel';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { callSignal, tokenHolder, withoutSignInRequest, withStopSignal } from '../../src/backend/signInToken';
import { isStopCut } from '../../src/backend/stopped';
import { deferred } from '../fixtures/deferred';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const question = { model: 'fast', prompt: 'q' } as const;

/** A fetch that never answers and records its signal, so the test can stop the request mid-call. */
function stalledFetch() {
  const entered = deferred<void>();
  const seen = { calls: 0, signal: undefined as AbortSignal | null | undefined };
  const fetch = ((_url: unknown, init?: RequestInit) => {
    seen.calls++;
    seen.signal = init?.signal;
    entered.resolve();
    // like a real fetch: an already stopped signal refuses at once
    if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
    return new Promise<Response>((_, refuse) => {
      init?.signal?.addEventListener('abort', () => refuse(init.signal!.reason));
    });
  }) as typeof globalThis.fetch;
  return { seen, fetch, entered: entered.promise };
}

const connectors = {
  claude: (fetch: typeof globalThis.fetch) => claudeService({ key: 'k', models: claudeTiers, fetch }),
  north: (fetch: typeof globalThis.fetch) => northService({
    address: 'https://north.example.com', token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: MODELS,
    fetch,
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
    const { seen, fetch, entered } = stalledFetch();
    const stop = new AbortController();
    const call = withStopSignal(stop.signal, () => connect(fetch).complete(question));
    const outcome = call.catch((error: unknown) => error);
    await entered;
    expect(seen.calls).toBe(1);
    stop.abort();
    const error = await outcome;
    expect(error).toMatchObject({ code: 'unreachable' });
    // the connector saw its own call end for the stop, so it says the stop cut it
    expect(isStopCut(error)).toBe(true);
    expect(seen.calls).toBe(1);
    expect(seen.signal?.aborted).toBe(true);
  });

  it('refuses a call that starts after the stop, without sending it', async () => {
    const { seen, fetch } = stalledFetch();
    const stop = new AbortController();
    stop.abort();
    const error = await withStopSignal(stop.signal, () => connect(fetch).complete(question))
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(isStopCut(error)).toBe(true);
    expect(seen.calls).toBeLessThanOrEqual(1);
  });
});

describe('the model list a command asks for', () => {
  it('stops with the command, though it enters its own sign-in request', async () => {
    const stalled = {
      models: () => new Promise((_, refuse) => {
        const stopped = Object.assign(new Error('stopped'), { code: 'unreachable' });
        callSignal(60_000).addEventListener('abort', () => refuse(stopped));
      }),
    };
    const holder = tokenHolder({ waitMs: 0, token: 'session' });
    const { service } = hostModelOptions(holder, undefined, stalled as never);
    const stop = new AbortController();
    const listing = withStopSignal(stop.signal, () => service.models());
    const outcome = expect(listing).rejects.toMatchObject({ code: 'unreachable' });
    stop.abort();
    await outcome;
  });
});

describe('work that does not opt in to a stop', () => {
  it('is not stopped, and background work started inside a stoppable command is out of its scope', async () => {
    const stop = new AbortController();
    stop.abort();
    expect(callSignal(60_000).aborted).toBe(false);
    const inside = withStopSignal(stop.signal, () => callSignal(60_000).aborted);
    const background = withStopSignal(stop.signal, () => withoutSignInRequest(() => callSignal(60_000).aborted));
    expect([inside, background]).toEqual([true, false]);
  });
});

describe('what must still happen after a stop', () => {
  it.each(['north', 'openai'] as const)('%s removes a stored file even for a stopped command', async (name) => {
    const sent: { method?: string; aborted?: boolean }[] = [];
    const fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push({ method: init?.method, aborted: init?.signal?.aborted });
      return Response.json({ deleted: true });
    }) as typeof globalThis.fetch;
    const stop = new AbortController();
    stop.abort();
    await withStopSignal(stop.signal, () => connectors[name](fetch).remove('file_1'));
    expect(sent).toEqual([{ method: 'DELETE', aborted: false }]);
  });

  it.each(['north', 'openai'] as const)('%s waits out a throttled cleanup after a stop, then removes', async (name) => {
    const times: number[] = [];
    const fetch = (async () => {
      times.push(Date.now());
      return times.length === 1
        ? new Response(null, { status: 429, headers: { 'retry-after': '1' } })
        : Response.json({ deleted: true });
    }) as typeof globalThis.fetch;
    const stop = new AbortController();
    stop.abort();
    await withStopSignal(stop.signal, () => connectors[name](fetch).remove('file_1'));
    expect(times).toHaveLength(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(900);
  });

  it.each(['openai', 'bedrock'] as const)(
    '%s ends a retry wait at once instead of sleeping out the service\'s Retry-After', async (name) => {
    const retryAfter = { 'retry-after': '30' };
    const busy = (async () => new Response(null, { status: 429, headers: retryAfter })) as typeof globalThis.fetch;
    const stop = new AbortController();
    const started = Date.now();
    const call = withStopSignal(stop.signal, () => connectors[name](busy).complete(question));
    const outcome = call.catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop.abort();
    const error = await outcome;
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(isStopCut(error)).toBe(true);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('model call deadlines', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['stop', 'timeout'] as const)('ends a POST on %s', (first) => {
    const stop = new AbortController();
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const signal = withStopSignal(stop.signal, () => callSignal(60_000, 'POST'));
    const reason = new Error('Model call ended');
    (first === 'stop' ? stop : timeout).abort(reason);
    expect(signal.reason).toBe(reason);
  });

  it('uses only the timeout for DELETE even after a stop', () => {
    const stop = AbortSignal.abort(new Error('Request stopped'));
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const signal = withStopSignal(stop, () => callSignal(60_000, 'DELETE'));
    expect(signal).toBe(timeout.signal);
    expect(signal.aborted).toBe(false);
    const reason = new Error('Cleanup timed out');
    timeout.abort(reason);
    expect(signal.reason).toBe(reason);
  });

  it('uses only the timeout outside a stop scope', () => {
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    expect(callSignal(60_000)).toBe(timeout.signal);
  });
});
