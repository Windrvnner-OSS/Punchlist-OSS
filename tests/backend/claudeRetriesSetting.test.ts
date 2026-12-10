// @vitest-environment node
// Editing the control file's `limits.aiRetries` changes how often the Claude connector asks a busy service again when
// the caller gives no number of its own.
import { expect, it, vi } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { fakeApi } from './claudeStandIn';

const setting = vi.hoisted(() => ({ aiRetries: 2 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get aiRetries() { return setting.aiRetries; } };
  return { ...actual, control: { ...actual.control, limits } };
});

/** a service that answers busy `times` times, with no wait asked for, and then like the stand-in */
function busyFor(times: number) {
  const api = fakeApi();
  let asked = 0;
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (new URL(new Request(url, init).url).pathname === '/v1/messages' && asked++ < times) {
      return new Response(null, { status: 429, headers: { 'retry-after-ms': '1' } });
    }
    return api.fetch(url, init);
  }) as typeof globalThis.fetch;
  return { fetch, asked: () => asked };
}

it.each([0, 1, 3])('asks a busy service again %i times before the failure shows', async (retries) => {
  setting.aiRetries = retries;
  const never = busyFor(retries + 1);
  await expect(
    claudeService({ key: 'test', models: claudeTiers, fetch: never.fetch }).complete({ model: 'fast', prompt: 'q' }),
  ).rejects.toBeTruthy();
  expect(never.asked()).toBe(retries + 1);
  const once = busyFor(retries);
  const service = claudeService({ key: 'test', models: claudeTiers, fetch: once.fetch });
  expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
  expect(once.asked()).toBe(retries + 1);
});
