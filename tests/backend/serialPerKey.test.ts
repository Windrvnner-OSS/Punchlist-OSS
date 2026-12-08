// @vitest-environment node
// #2009: the jobs for one key never overlap, a failed job does not block the next, and keys do not wait for each other.
import { expect, it } from 'vitest';
import { onePerKey, serialPerKey } from '../../src/backend/serialPerKey';

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('jobs for one key run one at a time, in the order asked for, however long each takes', async () => {
  const serial = serialPerKey();
  const events: string[] = [];
  const job = (name: string, ms: number) => serial('d1', async () => {
    events.push(`${name} start`);
    await later(ms);
    events.push(`${name} end`);
  });
  await Promise.all([job('a', 30), job('b', 1), job('c', 10)]);
  expect(events).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
});

it('a job that throws is reported to its caller and the next job still runs', async () => {
  const serial = serialPerKey();
  const failed = serial('d1', async () => { throw new Error('write failed'); });
  const next = serial('d1', async () => 'ran');
  await expect(failed).rejects.toThrow('write failed');
  expect(await next).toBe('ran');
});

it('another key does not wait for a slow job', async () => {
  const serial = serialPerKey();
  const slow = serial('d1', () => later(50));
  expect(await serial('d2', async () => 'at once')).toBe('at once');
  await slow;
});

it('onePerKey skips a run asked for while one is waiting, and runs again once it ends', async () => {
  const runs: string[] = [];
  const tick = onePerKey(serialPerKey(), async (key) => {
    runs.push(key);
    await later(5);
  });
  await Promise.all([tick('d1'), tick('d1'), tick('d1'), tick('d2')]);
  expect(runs).toEqual(['d1', 'd2']);
  await tick('d1');
  expect(runs).toEqual(['d1', 'd2', 'd1']);
});

// #2009: a cleanup queued for one part of a deal's round must not remove the part that replaced it while it waited.
it('stopWatching with a named part leaves a replacement part and its timer alone', async () => {
  const { stopWatching } = await import('../../src/backend/checkLeave');
  const cleared: unknown[] = [];
  const realClear = globalThis.clearInterval;
  globalThis.clearInterval = ((timer: unknown) => { cleared.push(timer); }) as typeof clearInterval;
  try {
    const old = { timer: 1 as never };
    const replacement = { timer: 2 as never };
    const parts = new Map([['d1', replacement]]);
    stopWatching(parts, 'd1', old);
    expect(parts.get('d1')).toBe(replacement);
    expect(cleared).toEqual([]);
    stopWatching(parts, 'd1', replacement);
    expect(parts.has('d1')).toBe(false);
    expect(cleared).toEqual([2]);
  } finally {
    globalThis.clearInterval = realClear;
  }
});
