// @vitest-environment node
// #2009: a failure is its stop's only when the wait or connector that saw the stop says so (`stopCut`). A real outage
// (a service still busy after its retries) that lands as the stop fires stays an outage, so it is kept and logged.
import { FAST_QUESTION as question } from './connectorAgentKit';
import { describe, expect, it } from 'vitest';
import { claudeErrorBody } from './claudeStandIn';
import { deferred } from '../fixtures/deferred';
import { claudeTestService } from './claudeTestService';
import { fakeApi } from './claudeStandIn';
import { failure } from '../../src/backend/aiFailure';
import { runStoppable, tokenHolder, withSignInCap, withStopSignal } from '../../src/backend/signInToken';
import { cutByStop, endedByStop, isStopCut, stopCut, stopNotOutage } from '../../src/backend/stopped';

const busy = () => Object.assign(new Error('The service is busy (503): overloaded'), { code: 'unreachable' });

const stopMessage = 'The caller went away';

function stopCaller(stop: AbortController) {
  stop.abort(new Error(stopMessage));
}

function stopped() {
  const stop = new AbortController();
  stopCaller(stop);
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
    const cut = failure(stopCut(new Error('fetch aborted'), stop.reason), 'The check could not finish');
    withStopSignal(stop, () => {
      expect(endedByStop(cut)).toBe(true);
      expect(stopNotOutage(cut)).toEqual({
        ok: false,
        error: {
          kind: 'failed', reason: 'stopped', message: stopMessage,
          cause: expect.stringContaining('fetch aborted'),
        },
      });
    });
  });
});

function busyReply() {
  return Response.json(claudeErrorBody('overloaded_error', 'overloaded'), { status: 503 });
}

describe('a model call that sees the stop', () => {
  it('ends with a marked cut before the service replies', async () => {
    const stop = new AbortController();
    const entered = deferred<void>();
    const reply = deferred<Response>();
    const service = claudeTestService(fakeApi(), {
      fetch: () => {
        entered.resolve();
        return reply.promise;
      },
    });
    const waiting = withStopSignal(stop.signal, () => service.complete(question));
    try {
      await entered.promise;
      stopCaller(stop);
      await expect(waiting).rejects.toMatchObject({
        code: 'unreachable', stopCut: true, message: expect.stringContaining(stopMessage),
      });
    } finally {
      reply.resolve(busyReply());
    }
  });

  it('keeps an outage that settled before the stop', async () => {
    const stop = new AbortController();
    const service = claudeTestService(fakeApi(), { fetch: async () => busyReply() });
    const waiting = withStopSignal(stop.signal, () => service.complete(question));
    const error = await waiting.catch((error: unknown) => error);
    stopCaller(stop);
    expect(error).toMatchObject({ code: 'unreachable', message: expect.stringContaining('overloaded') });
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
    stopCaller(caller);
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
