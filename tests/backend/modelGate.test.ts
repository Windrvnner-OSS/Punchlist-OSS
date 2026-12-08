// @vitest-environment node
/** The gate on parallel model work: a cap, cut back on a busy reply, raised again on clean runs (parallel checks). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGate } from '../../src/backend/modelGate';
import { isStopCut } from '../../src/backend/stopCut';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** hold `count` slots at once and return their releases */
async function take(gate: ReturnType<typeof createGate>, count: number) {
  const releases: (() => void)[] = [];
  for (let i = 0; i < count; i++) releases.push(await gate.acquire());
  return releases;
}

/** one clean run: take a slot and give it back */
async function cleanRuns(gate: ReturnType<typeof createGate>, count: number) {
  for (let i = 0; i < count; i++) (await gate.acquire())();
}

describe('createGate', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('lets at most the maximum run at once and starts the next as one finishes', async () => {
    const gate = createGate({ max: () => 2 });
    const [first] = await take(gate, 2);
    let third = false;
    void gate.acquire().then(() => { third = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(third).toBe(false);
    first();
    await vi.advanceTimersByTimeAsync(0);
    expect(third).toBe(true);
  });

  it('starts waiting runs in the order they asked', async () => {
    const gate = createGate({ max: () => 1 });
    const [hold] = await take(gate, 1);
    const order: number[] = [];
    for (const n of [1, 2, 3]) void gate.acquire().then((release) => { order.push(n); release(); });
    hold();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual([1, 2, 3]);
  });

  it('halves the limit on a busy reply, never below one', () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled();
    expect(gate.limit()).toBe(2);
    return Promise.resolve().then(async () => {
      await vi.advanceTimersByTimeAsync(SECOND * 3);
      gate.throttled();
      expect(gate.limit()).toBe(1);
      await vi.advanceTimersByTimeAsync(SECOND * 3);
      gate.throttled();
      expect(gate.limit()).toBe(1);
    });
  });

  it('cuts once for a burst: replies from runs already in flight do not cut again', async () => {
    const gate = createGate({ max: () => 4 });
    const releases = await take(gate, 4);
    gate.throttled();
    gate.throttled();
    gate.throttled();
    expect(gate.limit()).toBe(2);
    for (const release of releases) release();
    await vi.advanceTimersByTimeAsync(SECOND * 3);
    gate.throttled();
    expect(gate.limit()).toBe(1);
  });

  it('pauses new starts for the retry wait, 2 seconds when the service gave none', async () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled();
    let started = false;
    void gate.acquire().then(() => { started = true; });
    await vi.advanceTimersByTimeAsync(2 * SECOND - 1);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(true);
  });

  it('pauses for the wait the service named, at most a minute', async () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled(10 * MINUTE);
    let started = false;
    void gate.acquire().then(() => { started = true; });
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(true);
  });

  it('rises by one after 25 clean runs, and no more than once a minute', async () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled();
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(gate.limit()).toBe(2);
    await cleanRuns(gate, 25);
    expect(gate.limit()).toBe(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await cleanRuns(gate, 25);
    expect(gate.limit()).toBe(3);
    await cleanRuns(gate, 25);
    expect(gate.limit()).toBe(3);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await cleanRuns(gate, 25);
    expect(gate.limit()).toBe(4);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await cleanRuns(gate, 50);
    expect(gate.limit()).toBe(4);
  });

  it('does not count a run that met a busy reply as clean', async () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled();
    await vi.advanceTimersByTimeAsync(2 * SECOND + MINUTE);
    for (let i = 0; i < 24; i++) (await gate.acquire())();
    const release = await gate.acquire();
    gate.throttled();
    release();
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(gate.limit()).toBe(1);
  });

  it('does not count a slot given back without asking anything as a clean run', async () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled();
    await vi.advanceTimersByTimeAsync(2 * SECOND + MINUTE);
    for (let i = 0; i < 40; i++) (await gate.acquire())(false);
    expect(gate.limit()).toBe(2);
  });

  it('takes busy replies one after another, while the pause runs, as one burst', async () => {
    const gate = createGate({ max: () => 4 });
    gate.throttled(2 * SECOND);
    gate.throttled(2 * SECOND);
    expect(gate.limit()).toBe(2);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    gate.throttled(2 * SECOND);
    expect(gate.limit()).toBe(1);
  });

  it('follows the maximum when the setting changes', async () => {
    let max = 4;
    const gate = createGate({ max: () => max });
    max = 2;
    const [first] = await take(gate, 2);
    let third = false;
    void gate.acquire().then(() => { third = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(third).toBe(false);
    first();
  });

  it('gives a slot back once, however many times a run releases it', async () => {
    const gate = createGate({ max: () => 1 });
    const release = await gate.acquire();
    release();
    release();
    const [next] = await take(gate, 1);
    let blocked = true;
    void gate.acquire().then(() => { blocked = false; });
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked).toBe(true);
    next();
  });

  describe('a waiter whose stop fires (#2009)', () => {
    it('ends at once with the stop\'s cut and leaves the queue; the next waiter still gets the slot', async () => {
      const gate = createGate({ max: () => 1 });
      const [hold] = await take(gate, 1);
      const stop = new AbortController();
      const stopped = gate.acquire(stop.signal).then(() => 'granted', (error: unknown) => error);
      let next = false;
      void gate.acquire().then(() => { next = true; });
      stop.abort(new Error('The connection closed'));
      const error = await stopped;
      expect(isStopCut(error)).toBe(true);
      expect(String(error)).toContain('The connection closed');
      hold();
      await vi.advanceTimersByTimeAsync(0);
      expect(next).toBe(true);
    });

    it('ends at once while the gate is paused after a busy reply', async () => {
      const gate = createGate({ max: () => 4 });
      gate.throttled(60 * SECOND);
      const stop = new AbortController();
      const waited = gate.acquire(stop.signal).then(() => 'granted', (error: unknown) => isStopCut(error));
      await vi.advanceTimersByTimeAsync(SECOND);
      stop.abort(new Error('stop host'));
      expect(await waited).toBe(true);
    });

    it('takes no permit when its stop has already fired, so every slot stays free', async () => {
      const gate = createGate({ max: () => 1 });
      const stop = new AbortController();
      stop.abort(new Error('gone'));
      await expect(gate.acquire(stop.signal)).rejects.toMatchObject({ stopCut: true });
      const [only] = await take(gate, 1);
      only();
    });
  });
});
