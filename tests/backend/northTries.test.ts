// @vitest-environment node
// Editing the control file's `limits.busyTries`, `limits.dropTries` and `timings.processWait` changes how often
// North is asked again when it is busy or drops a request, and how long an uploaded file may be processed.
import { describe, expect, it, vi } from 'vitest';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';

const setting = vi.hoisted(() => ({ busyTries: 3, dropTries: 2, processWait: 5 * 60_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get busyTries() { return setting.busyTries; },
    get dropTries() { return setting.dropTries; },
  };
  const timings = { ...actual.control.timings, get processWait() { return setting.processWait; } };
  return { ...actual, control: { ...actual.control, limits, timings } };
});

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const service = (fetch: typeof globalThis.fetch) => northService({
  address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS, fetch,
  sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)), pollMs: 1,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

describe('a call North cannot take or loses', () => {
  it.each([1, 3, 5])('is made %i times while North says it is busy', async (tries) => {
    setting.busyTries = tries;
    let asked = 0;
    const busy = (async () => { asked++; return json({ detail: 'busy' }, 503); }) as typeof globalThis.fetch;
    await expect(service(busy).checkSignIn!()).rejects.toMatchObject({ code: 'unreachable' });
    expect(asked).toBe(tries);
    setting.busyTries = 3;
  });

  it.each([0, 2, 4])('is asked again %i times after the connection drops', async (again) => {
    setting.dropTries = again;
    let asked = 0;
    const dropped = (async () => { asked++; throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;
    await expect(service(dropped).checkSignIn!()).rejects.toMatchObject({ code: 'unreachable' });
    expect(asked).toBe(again + 1);
    setting.dropTries = 2;
  });
});

it('gives up on a file still processing after timings.processWait', async () => {
  setting.processWait = 30;
  const processing = (async () => json({ id: 'file_1', status: 'processing' })) as typeof globalThis.fetch;
  const started = Date.now();
  await expect(service(processing).upload({ name: 'Memo.pdf', bytes: new Uint8Array([1, 2, 3]) }))
    .rejects.toThrow(/still processing Memo.pdf/);
  expect(Date.now() - started).toBeLessThan(5000);
  setting.processWait = 5 * 60_000;
}, 10_000);
