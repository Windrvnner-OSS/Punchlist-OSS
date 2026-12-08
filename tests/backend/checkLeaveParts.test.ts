// @vitest-environment node
// #2009: what decides whether a stopped check leaves its round. Only a round the check began, with no other user on
// this PC in it, is left; a merge carries that on to the kept round; only the caller's stop counts, never the host's.
import { expect, it } from 'vitest';
import { latestOf, leaveIfStopped, mayLeave, stoppedByCaller } from '../../src/backend/checkLeave';
import { withStopSignal } from '../../src/backend/signInToken';

const part = (extra: object = {}) => ({ round: 'r_1', left: false, began: false, shared: false, ...extra });
const stopped = () => {
  const stop = new AbortController();
  stop.abort(new Error('The caller went away'));
  return stop.signal;
};

it('a round the check began, with nobody else on this PC in it, may be left', () => {
  expect(mayLeave(part({ began: true }))).toBe(true);
  expect(mayLeave(part())).toBe(false);
  expect(mayLeave(part({ began: true, shared: true }))).toBe(false);
});

it('a part merged into another round is followed to the part in the kept round', () => {
  const kept = part({ round: 'r_0', began: true });
  const first = part({ began: true, merged: { st: kept, epoch: 2 } });
  expect(latestOf(first)).toBe(kept);
  expect(latestOf(kept)).toBe(kept);
});

it('only the caller\'s stop counts as the caller\'s, never the host\'s', () => {
  expect(stoppedByCaller(undefined)).toBe(false);
  expect(withStopSignal(stopped(), () => stoppedByCaller(undefined))).toBe(true);
  expect(withStopSignal(stopped(), () => stoppedByCaller(new AbortController().signal))).toBe(true);
  expect(withStopSignal(stopped(), () => stoppedByCaller(stopped()))).toBe(false);
});

it('a share its caller stopped leaves the round the check began at once, following a merge', () => {
  const kept = part({ round: 'r_0', began: true });
  const first = part({ began: true, merged: { st: kept, epoch: 2 } });
  withStopSignal(stopped(), () => leaveIfStopped(first, undefined));
  expect(kept.left).toBe(true);
});

it('a share that was not stopped, a host stop, or a round shared on this PC is not left', () => {
  const going = part({ began: true });
  leaveIfStopped(going, undefined);
  const hostStopped = part({ began: true });
  withStopSignal(stopped(), () => leaveIfStopped(hostStopped, stopped()));
  const shared = part({ began: true, shared: true });
  withStopSignal(stopped(), () => leaveIfStopped(shared, undefined));
  expect([going.left, hostStopped.left, shared.left]).toEqual([false, false, false]);
});
