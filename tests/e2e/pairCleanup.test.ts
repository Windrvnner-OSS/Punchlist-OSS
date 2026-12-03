// @vitest-environment node
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import * as kit from './kit';
import { pair, roots } from './splitKit';

it('closes both PCs and stops the link when setup throws', async () => {
  const failure = new Error('setup interrupted');
  const closes: ReturnType<typeof vi.spyOn>[] = [];
  const pcApp = kit.pcApp;
  vi.spyOn(kit, 'pcApp').mockImplementation(async (...args) => {
    const pc = await pcApp(...args);
    closes.push(vi.spyOn(pc.backend, 'close'));
    return pc;
  });
  vi.spyOn(kit, 'until').mockRejectedValueOnce(failure);
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const cleared = vi.spyOn(globalThis, 'clearInterval');
  try {
    await expect(pair()).rejects.toBe(failure);
    expect(closes).toHaveLength(2);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
    // the link's timer is the one pair() starts before any PC; whichever order timers start in, one of them is stopped
    const stopped = cleared.mock.calls.map((call) => call[0]);
    expect(intervals.mock.results.some((started) => stopped.includes(started.value))).toBe(true);
  } finally {
    for (const close of closes) {
      if (close.mock.calls.length === 0) await close();
    }
    clearInterval(intervals.mock.results[0]?.value);
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  }
});
