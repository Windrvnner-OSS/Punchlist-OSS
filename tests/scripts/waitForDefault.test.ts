// @vitest-environment node
// vi.waitFor gives up after one second unless told otherwise. Tests wait on real-disk work that a slow disk can
// stretch past that, so the default waits as long as the real-disk deadline (tests/setup/waitFor.ts).
import { expect, it, vi } from 'vitest';

it('vi.waitFor with no options waits past one second for work that finishes', async () => {
  let ready = false;
  setTimeout(() => { ready = true; }, 1500);
  await vi.waitFor(() => expect(ready).toBe(true));
}, 10_000);

it('vi.waitFor still takes its own timeout', async () => {
  await expect(vi.waitFor(() => { throw new Error('never'); }, { timeout: 50, interval: 10 })).rejects.toThrow('never');
});
