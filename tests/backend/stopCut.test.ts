// @vitest-environment node
// #2009: a failure is its stop's only when the wait or connector that saw the stop says so (`stopCut`). A real outage
// (a service still busy after its retries) that lands as the stop fires stays an outage, so it is kept and logged.
import { describe, expect, it } from 'vitest';
import { failure } from '../../src/backend/aiFailure';
import { runStoppable, tokenHolder, withSignInCap, withStopSignal } from '../../src/backend/signInToken';
import { cutByStop, endedByStop, isStopCut, stopCut, stopNotOutage, untilCut } from '../../src/backend/stopped';

const busy = () => Object.assign(new Error('Claude is busy (503): overloaded'), { code: 'unreachable' });

function stopped() {
  const stop = new AbortController();
  stop.abort(new Error('The caller went away'));
  return stop.signal;
}

describe('a failure that lands as the stop fires', () => {
  it('keeps a busy outage as an outage', () => {
    const outage = failure(busy(), 'The check could not finish');
    withStopSignal(stopped(), () => {
      expect(cutByStop(outage)).toBeUndefined();
      expect(endedByStop(outage)).toBe(false);
      expect(stopNotOutage(outage)).toEqual(outage);
    });
  });

  it('reads a call the stop cut as the stop\'s, with the stop\'s reason and what was said', () => {
    const stop = stopped();
    const error = Object.assign(stopCut(new Error('fetch aborted'), stop.reason), { requestId: 'cut-request' });
    const cut = failure(error, 'The check could not finish');
    withStopSignal(stop, () => {
      expect(endedByStop(cut)).toBe(true);
      expect(stopNotOutage(cut)).toEqual({
        ok: false,
        error: {
          kind: 'failed', reason: 'stopped', message: 'The caller went away',
          cause: expect.stringContaining('fetch aborted'), requestId: 'cut-request', stopCut: true,
        },
      });
    });
  });
});

describe('a wait that sees the stop', () => {
  it('ends with a cut the stop marked', async () => {
    const stop = new AbortController();
    const waiting = withStopSignal(stop.signal, () => untilCut(new Promise<never>(() => undefined)));
    stop.abort(new Error('The caller went away'));
    const error = await waiting.catch((e: unknown) => e);
    expect(isStopCut(error)).toBe(true);
    expect(error).toMatchObject({ code: 'unreachable', message: expect.stringContaining('The caller went away') });
  });

  it('keeps an outage that settled before the stop', async () => {
    const stop = new AbortController();
    const waiting = withStopSignal(stop.signal, () => untilCut(Promise.reject(busy())));
    const error = await waiting.catch((e: unknown) => e);
    stop.abort(new Error('The caller went away'));
    expect(isStopCut(error)).toBe(false);
  });
});

describe('a sign-in wait that sees the stop', () => {
  it('ends a recovery wait its request\'s stop ended as the stop\'s cut', async () => {
    const holder = tokenHolder({ waitMs: 60_000, token: 'old' });
    const caller = new AbortController();
    const waiting = holder.withRequest(caller.signal, () => runStoppable(async () => {
      holder.refused('old');
      return holder.get();
    })).catch((e: unknown) => e);
    caller.abort(new Error('The caller went away'));
    const error = await waiting;
    expect(error).toMatchObject({ code: 'unreachable', signedOut: true });
    expect(isStopCut(error)).toBe(true);
  });

  it('keeps a recovery wait that ran out of time as signed out, not the stop\'s', async () => {
    const holder = tokenHolder({ token: 'old' });
    const caller = new AbortController();
    const error = await holder.withRequest(caller.signal, () => runStoppable(async () => {
      holder.refused('old');
      return withSignInCap(5, () => holder.get());
    })).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'unreachable', signedOut: true });
    expect(isStopCut(error)).toBe(false);
  });
});
