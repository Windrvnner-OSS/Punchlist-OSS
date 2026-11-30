// @vitest-environment node
// Editing the control file's `timings.modelCall` changes how long a request to the model service may take before it
// counts as the service not being reached, when the connector is given no time of its own.
import { expect, it, vi } from 'vitest';
import { openAiService } from '../../src/backend/openai';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';

const setting = vi.hoisted(() => ({ modelCall: 10 * 60_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const timings = { ...actual.control.timings, get modelCall() { return setting.modelCall; } };
  return { ...actual, control: { ...actual.control, timings } };
});

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };

/** a service that never answers: the request ends only when its time is up */
const silent = (async (_url: string | URL | Request, init?: RequestInit) => {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}) as typeof globalThis.fetch;

it('gives up on a silent OpenAI-compatible service after timings.modelCall', async () => {
  setting.modelCall = 40;
  const service = openAiService({ base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: silent,
    maxRetries: 0, retryMs: 1 });
  const started = Date.now();
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
  expect(Date.now() - started).toBeLessThan(5000);
}, 10_000);

it('gives up on a silent North service after timings.modelCall', async () => {
  setting.modelCall = 40;
  const service = northService({ address: 'https://north.example', token: tokenHolder({ token: 'good-token' }),
    models: MODELS, fetch: silent, sleep: async () => undefined, pollMs: 1 });
  const started = Date.now();
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
  expect(Date.now() - started).toBeLessThan(5000);
}, 10_000);
