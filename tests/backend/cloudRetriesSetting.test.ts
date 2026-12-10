// @vitest-environment node
// Editing the control file's `limits.aiRetries` and `timings.modelCall` changes how often the cloud connector asks a
// busy service again, and how long it waits for a reply; the Claude connector waits as long for a reply.
import { describe, expect, it, vi } from 'vitest';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { tokenHolder } from '../../src/backend/signInToken';

const setting = vi.hoisted(() => ({ aiRetries: 2, modelCall: 10 * 60_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get aiRetries() { return setting.aiRetries; } };
  const timings = { ...actual.control.timings, get modelCall() { return setting.modelCall; } };
  return { ...actual, control: { ...actual.control, limits, timings } };
});

const MODELS = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };
const cloud = (fetch: typeof globalThis.fetch) => cloudClaudeService({
  route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
  key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: MODELS, fetch, retryMs: 1,
});
/** a service that never answers: the request ends only when its time is up */
const silent = (async (_url: string | URL | Request, init?: RequestInit) => {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}) as typeof globalThis.fetch;

describe('a busy cloud service is asked again as often as limits.aiRetries says', () => {
  it.each([0, 1, 4])('%i times, and then reported unreachable', async (retries) => {
    setting.aiRetries = retries;
    let requests = 0;
    const busy = (async () => {
      requests++;
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
    }) as typeof globalThis.fetch;
    await expect(cloud(busy).complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(requests).toBe(retries + 1);
    setting.aiRetries = 2;
  });
});

describe('a service that never answers is given up on after timings.modelCall', () => {
  it('on the cloud connector', async () => {
    setting.modelCall = 40;
    const started = Date.now();
    await expect(cloud(silent).complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);

  it('on the Claude connector', async () => {
    setting.modelCall = 40;
    const service = claudeService({ key: 'test', models: claudeTiers, fetch: silent, maxRetries: 0 });
    const started = Date.now();
    await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);
});
