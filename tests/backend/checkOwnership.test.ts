// @vitest-environment node
// #2009: who owns this PC's work on a check round.
import { expect, it, vi } from 'vitest';
import { checkOwnership } from '../../src/backend/checkOwnership';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';

const command = () => new AbortController();

it('a batch out on a round ends with the stop that ends the round', () => {
  const ownership = checkOwnership(undefined);
  const left = vi.fn();
  const caller = command();
  ownership.join('A', left, caller.signal);
  let batchOnA: AbortSignal | undefined;
  ownership.run('A', () => { batchOnA = currentStopSignal(); });
  caller.abort(new Error('stopped'));
  expect(ownership.stopped('A')).toBe(true);
  expect(left).toHaveBeenCalledTimes(1);
  expect(batchOnA?.aborted).toBe(true);
});

it('work the watchers join is the app\'s: no command\'s stop ends it, and it runs with no stop but its own', () => {
  const ownership = checkOwnership(undefined);
  const left = vi.fn();
  ownership.join('A', left, undefined);
  const caller = command();
  ownership.join('A', left, caller.signal);
  caller.abort(new Error('stopped'));
  expect(ownership.stopped('A')).toBe(false);
  expect(left).not.toHaveBeenCalled();
  let seen: AbortSignal | undefined;
  ownership.run('A', () => { seen = currentStopSignal(); });
  expect(seen?.aborted).toBe(false);
  expect(seen).not.toBe(caller.signal);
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


it('a round that is dropped ends the batch still out on it, owned by a command or by the app', () => {
  for (const owner of [command().signal, undefined]) {
    const ownership = checkOwnership(undefined);
    ownership.join('A', vi.fn(), owner);
    let batchOnA: AbortSignal | undefined;
    ownership.run('A', () => { batchOnA = currentStopSignal(); });
    expect(batchOnA?.aborted).toBe(false);
    ownership.drop('A');
    expect(batchOnA?.aborted).toBe(true);
  }
});

it('a dropped round is not a stop to leave for', () => {
  const ownership = checkOwnership(undefined);
  const left = vi.fn();
  ownership.join('A', left, command().signal);
  ownership.drop('A');
  expect(left).not.toHaveBeenCalled();
});
