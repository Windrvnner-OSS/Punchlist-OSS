// @vitest-environment node
// #2009: a command's stop ends only its wait for the round's share. The share itself keeps running, so it must stay
// in the backend's drain until it is done; otherwise teardown closes the backend while the share still writes.
import { describe, it, expect } from 'vitest';
import { workShare } from '../../src/backend/checkRoundJoin';
import { deferred } from '../fixtures/deferred';
import { withStopSignal } from '../../src/backend/signInToken';

describe('workShare', () => {
  it('keeps a share running after its caller stopped in the drain until the share is done', async () => {
    const tracked: Promise<unknown>[] = [];
    const entered = deferred<void>();
    const registered = deferred<Promise<unknown>[]>();
    const held = deferred<void>();
    const calls: string[][] = [];
    const port = {
      mineOf: () => ({}),
      failedShare: async () => {},
      inLane: (_d: string, go: () => Promise<unknown>) => go(),
      share: (...args: string[]) => {
        calls.push(args.slice(0, 2));
        entered.resolve();
        return held.promise;
      },
      track: (work: Promise<unknown>) => {
        tracked.push(work);
        registered.resolve(tracked);
      },
    };
    const stop = new AbortController();
    const run = withStopSignal(stop.signal, () => workShare(port as never, 'd1', 'r1'));
    try {
      await entered.promise;
      expect(tracked).toEqual([]);
      stop.abort(new Error('stopped'));
      await run;
      const work = await registered.promise;
      expect(work).toHaveLength(1);
      const unfinished = Symbol('unfinished');
      expect(await Promise.race([work[0], unfinished])).toBe(unfinished);
    } finally {
      held.resolve();
      await Promise.allSettled([run, ...tracked]);
    }
    expect(calls).toEqual([['d1', 'r1']]);
    await expect(tracked[0]).resolves.toBeUndefined();
  });
});
