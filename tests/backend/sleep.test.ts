// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { sleep } from '../../src/backend/sleep';

it('keeps a normal wait referenced and lets a background wait release its reference', async () => {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  try {
    const normal = sleep(1);
    const background = sleep(1, false);

    expect(timers.mock.results[0].value.hasRef()).toBe(true);
    expect(timers.mock.results[1].value.hasRef()).toBe(false);
    await expect(Promise.all([normal, background])).resolves.toEqual([undefined, undefined]);
  } finally {
    timers.mockRestore();
  }
});
