// @vitest-environment node
// A connector's doubled wait between tries stays within what a timer holds, however many tries limits.* allows.
import { describe, expect, it, vi } from 'vitest';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { tokenHolder } from '../../src/backend/signInToken';
import { ReportSweeps } from '../../src/backend/reportsKit';

const timerMax = 2 ** 31 - 1;
/** The longest wait: the cap, shortened by at most the 25% of jitter, and never above what a timer holds. */
const nearTimerMax = (longest: number) => {
  expect(longest).toBeLessThanOrEqual(timerMax);
  expect(longest).toBeGreaterThanOrEqual(timerMax * 0.75);
};

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return { ...actual, control: { ...actual.control, limits: { ...actual.control.limits, aiRetries: 30 } } };
});

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const busy = (async () => new Response('busy', { status: 503 })) as typeof globalThis.fetch;
const dropped = (async () => { throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;

describe('no connector asks a timer for more than it holds', () => {
  it('North, after 30 dropped connections', async () => {
    const waits: number[] = [];
    const service = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS, fetch: dropped,
      sleep: async (ms) => { waits.push(ms); }, dropTries: 30,
    });
    await expect(service.checkSignIn!()).rejects.toMatchObject({ code: 'unreachable' });
    expect(waits).toHaveLength(30);
    nearTimerMax(Math.max(...waits));
  });

  it('the OpenAI-compatible connector, after 30 busy answers', async () => {
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      return real(run, 0);
    }) as typeof setTimeout);
    try {
      const service = openAiService({
        base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: busy, maxRetries: 30, retryMs: 1000,
      });
      await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toBeTruthy();
    } finally {
      spy.mockRestore();
    }
    nearTimerMax(Math.max(...waits.filter((ms) => ms > 100)));
  });

  it('a failed report sweep, tried again after each failure in a row', async () => {
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      return real(run, 0);
    }) as typeof setTimeout);
    const sweeps = new ReportSweeps({
      later: (work) => { void work(); },
      sweep: async () => { throw new Error('refused'); },
      unreachable: () => false,
      retryEvery: () => 1_500_000_000,
      now: Date.now,
      readDue: () => {},
    });
    try {
      sweeps.soon('d1');
      for (let round = 0; round < 8; round++) await new Promise((done) => real(done, 5));
    } finally {
      spy.mockRestore();
      sweeps.close();
    }
    expect(waits.length).toBeGreaterThan(2);
    nearTimerMax(Math.max(...waits));
  });

  it('the cloud connector, after 30 busy answers', async () => {
    const waits: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      return real(run, 0);
    }) as typeof setTimeout);
    const service = cloudClaudeService({
      route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
      key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: MODELS, fetch: busy, retryMs: 1000,
    });
    try {
      await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    } finally {
      spy.mockRestore();
    }
    nearTimerMax(Math.max(...waits.filter((ms) => ms > 100)));
  });
});
