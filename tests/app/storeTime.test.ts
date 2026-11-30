// @vitest-environment node
// The Store owns time: screens ask it for a timeout, an interval, and the clock (#1407).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { memRepo, disk } from '../adapters/memRepo';

const clock = { now: () => '2026-11-19T10:00:00.000Z' };
const ids = { next: (kind: string) => `${kind}_01HZZZZZZZZZZZZZZZZ0000000` };
const fsStub = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };

function headlessStore(): Store {
  const options = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  return new Store({
    repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
    session: mockSession(options), local: new MemoryLocal(), clock, ids,
  }, []);
}

describe('the Store clock and timers', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('after fires once at its delay', () => {
    const store = headlessStore();
    const fn = vi.fn();
    store.after(100, fn);
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('after does not fire once cancelled', () => {
    const store = headlessStore();
    const fn = vi.fn();
    store.after(100, fn)();
    vi.advanceTimersByTime(500);
    expect(fn).not.toHaveBeenCalled();
  });

  it('repeat fires repeatedly and stops after cancel', () => {
    const store = headlessStore();
    const fn = vi.fn();
    const cancel = store.repeat(10, fn);
    vi.advanceTimersByTime(35);
    expect(fn).toHaveBeenCalledTimes(3);
    cancel();
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('now follows the fake clock', () => {
    const store = headlessStore();
    vi.setSystemTime(1_000);
    expect(store.now()).toBe(1_000);
    vi.advanceTimersByTime(250);
    expect(store.now()).toBe(1_250);
  });
});

describe('the time a research run has taken', () => {
  it('counts from the start of the run to now, and is zero with no start', async () => {
    const { researchElapsedMs } = await import('../../src/app/research');
    expect(researchElapsedMs('2026-11-19T10:00:00.000Z', Date.parse('2026-11-19T10:00:03.500Z'))).toBe(3500);
    expect(researchElapsedMs(undefined, 5_000)).toBe(0);
  });
});
