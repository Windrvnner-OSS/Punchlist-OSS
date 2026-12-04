import { expect, it, vi } from 'vitest';
// @ts-expect-error The Playwright smoke helper is standalone JavaScript.
import { useFolder } from './operationControlWindow.mjs';
import { deferred } from './hostLifecycleHarness';

it('waits for the new Store after the replacement document has loaded', async () => {
  const loaded = deferred<void>();
  const ready = deferred<void>();
  const page = {
    waitForEvent: vi.fn(() => loaded.promise),
    evaluate: vi.fn(async () => ({ ok: true })),
    waitForFunction: vi.fn(() => ready.promise),
  };
  const next = useFolder(page, 'next folder');
  loaded.resolve();
  const opening = await Promise.race([next, new Promise((resolve) => setImmediate(() => resolve('waiting')))]);
  expect(opening).toBe('waiting');
  expect(page.waitForFunction).toHaveBeenCalledOnce();
  ready.resolve();
  await expect(next).resolves.toEqual({ ok: true });
});
