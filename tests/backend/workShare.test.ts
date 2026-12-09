// @vitest-environment node
// #2009: a command's stop ends only its wait for the round's share. The share itself keeps running, so it must stay
// in the backend's drain until it is done; otherwise teardown closes the backend while the share still writes.
import { describe, it, expect } from 'vitest';
import { workShare } from '../../src/backend/checkRoundJoin';
import { withStopSignal } from '../../src/backend/signInToken';

describe('workShare', () => {
  it('keeps a share running after its caller stopped in the drain until the share is done', async () => {
    const tracked: Promise<unknown>[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const port = {
      mineOf: () => ({}),
      failedShare: async () => {},
      inLane: (_d: string, go: () => Promise<unknown>) => go(),
      share: () => held,
      track: (work: Promise<unknown>) => { tracked.push(work); },
    };
    const stop = new AbortController();
    const run = withStopSignal(stop.signal, () => workShare(port as never, 'd1', 'r1'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort(new Error('stopped'));
    await run.catch(() => undefined);
    expect(tracked).toHaveLength(1);
    let drained = false;
    void tracked[0].then(() => { drained = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(drained).toBe(false);
    release();
    await tracked[0];
    expect(drained).toBe(true);
  });
});
