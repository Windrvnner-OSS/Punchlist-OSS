import { expect, it } from 'vitest';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { ownerStop, runSharedWork } from '../../src/backend/workOwners';

it('replaces the request stop without making shared work a command owner', async () => {
  const request = new AbortController().signal;
  const shared = new AbortController().signal;
  const stop = () => currentStopSignal();
  expect(withStopSignal(request, () => runSharedWork(undefined, stop))).toBeUndefined();
  expect(runSharedWork(shared, stop)).toBe(shared);
  expect(runSharedWork(undefined, stop, shared)).toBe(shared);
  const failure = new Error('shared work failed');
  await expect(runSharedWork(shared, async () => {
    await Promise.resolve();
    expect(stop()).toBe(shared);
    expect(withStopSignal(request, () => ownerStop(shared))).toBeUndefined();
    throw failure;
  })).rejects.toBe(failure);
});

it.each(['host', 'owner'] as const)('keeps the first stop reason when %s aborts first', (first) => {
  const hosts = { host: new AbortController(), owner: new AbortController() };
  const stop = runSharedWork(hosts.host.signal, currentStopSignal, hosts.owner.signal);
  expect(stop?.aborted).toBe(false);
  hosts[first].abort(first);
  hosts[first === 'host' ? 'owner' : 'host'].abort('later');
  expect(stop?.reason).toBe(first);
  expect(runSharedWork(hosts.host.signal, currentStopSignal, hosts.owner.signal)?.reason)
    .toBe(hosts.host.signal.reason);
});
