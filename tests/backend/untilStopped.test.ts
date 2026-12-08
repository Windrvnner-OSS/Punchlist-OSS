// @vitest-environment node
// #2009: the one helper that races a caller's own wait against its stop signal.
import { expect, it } from 'vitest';
import { fail, ok, type Result } from '../../src/domain/result';
import { onStop, stoppedFailure, untilStopped } from '../../src/backend/stopped';

const never = () => new Promise<Result<string>>(() => undefined);
const stopped = (reason: unknown) => fail({ kind: 'failed', message: `stopped: ${String(reason)}` });

it('returns the work when there is no signal', async () => {
  expect(await untilStopped(Promise.resolve(ok('done')), undefined, stopped)).toEqual(ok('done'));
});

it('returns the stopped failure, built from the real abort reason, when the signal aborts first', async () => {
  const stop = new AbortController();
  const waiting = untilStopped(never(), stop.signal, stopped);
  stop.abort('connection closed');
  expect(await waiting).toEqual(stopped('connection closed'));
});

it('returns the stopped failure at once when the signal had already aborted', async () => {
  const stop = new AbortController();
  stop.abort('host closing');
  expect(await untilStopped(never(), stop.signal, stopped)).toEqual(stopped('host closing'));
});

it('returns the work when it settles before the stop, and lets the work run on after a stop', async () => {
  const stop = new AbortController();
  expect(await untilStopped(Promise.resolve(ok('done')), stop.signal, stopped)).toEqual(ok('done'));
  stop.abort();
});

it('names the abort reason in the stopped failure the shared builder makes', () => {
  const stop = new AbortController();
  stop.abort(new Error('The connection closed'));
  const expected = fail({ kind: 'failed', reason: 'stopped', message: 'The connection closed' });
  expect(stoppedFailure(stop.signal.reason)).toEqual(expected);
});

it('runs a stop action once when the signal aborts, at once when it already had, and never after its release', () => {
  const calls: string[] = [];
  const later = new AbortController();
  onStop(later.signal, () => calls.push('later'));
  later.abort();
  later.abort();
  const before = new AbortController();
  before.abort();
  onStop(before.signal, () => calls.push('before'));
  const released = new AbortController();
  onStop(released.signal, () => calls.push('released'))();
  released.abort();
  expect(onStop(undefined, () => calls.push('none'))).toBeTypeOf('function');
  expect(calls).toEqual(['later', 'before']);
});
