// @vitest-environment node
// #2009: who owns this PC's work on a check round, through a merge of rounds.
import { expect, it, vi } from 'vitest';
import { checkOwnership } from '../../src/backend/checkOwnership';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';

const command = () => new AbortController();

it('a round merged into another keeps its owners, and ends with the kept round', () => {
  const ownership = checkOwnership(undefined);
  const [leftA, leftB] = [vi.fn(), vi.fn()];
  const caller = command();
  ownership.join('A', leftA, caller.signal);
  let batchOnA: AbortSignal | undefined;
  ownership.run('A', () => { batchOnA = currentStopSignal(); });
  // the watcher merges A into B: it joins B with no owner of its own, and that must not make B the app's
  ownership.merge('A', 'B', leftB);
  caller.abort(new Error('stopped'));
  expect(ownership.stopped('B')).toBe(true);
  expect(leftB).toHaveBeenCalledTimes(1);
  // a batch still out in A ends with the stop that ended B
  expect(batchOnA?.aborted).toBe(true);
});

it('work the watchers join is the app\'s: no command\'s stop ends it, and it runs with no stop but the host\'s', () => {
  const ownership = checkOwnership(undefined);
  const left = vi.fn();
  ownership.join('A', left, undefined);
  const caller = command();
  ownership.join('A', left, caller.signal);
  caller.abort(new Error('stopped'));
  expect(ownership.stopped('A')).toBe(false);
  expect(left).not.toHaveBeenCalled();
  let seen: AbortSignal | undefined | 'unset' = 'unset';
  ownership.run('A', () => { seen = currentStopSignal(); });
  expect(seen).toBeUndefined();
});

it('a command that ended on its own leaves the round to carry on, whatever its connection does later', () => {
  const ownership = checkOwnership(undefined);
  const caller = command();
  ownership.join('A', vi.fn(), caller.signal);
  ownership.finish(caller.signal);
  caller.abort(new Error('the connection closed'));
  expect(ownership.stopped('A')).toBe(false);
});

it('host work is no command: its stop is the host\'s', () => {
  const host = command();
  const ownership = checkOwnership(host.signal);
  expect(withStopSignal(host.signal, () => ownership.ownerStop())).toBeUndefined();
  const caller = command();
  expect(withStopSignal(caller.signal, () => ownership.ownerStop())).toBe(caller.signal);
});

it('code running a round\'s work is no command, whatever stop it runs under', () => {
  const host = command();
  const ownership = checkOwnership(host.signal);
  const caller = command();
  ownership.join('A', vi.fn(), caller.signal);
  const seen = withStopSignal(caller.signal, () => ownership.run('A', () => ownership.ownerStop()));
  expect(seen).toBeUndefined();
});

it('the app\'s work stays the app\'s when a round a command owns is merged into it, and the reverse keeps owners', () => {
  const ownership = checkOwnership(undefined);
  const caller = command();
  ownership.join('A', vi.fn(), undefined);
  ownership.join('B', vi.fn(), caller.signal);
  ownership.merge('A', 'B', vi.fn());
  caller.abort(new Error('stopped'));
  expect(ownership.stopped('B')).toBe(false);
});
