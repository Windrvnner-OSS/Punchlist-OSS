// @vitest-environment node
// #2009: a request waiting for replacement credentials, when the host shuts down, ends as the stop's cut.
import { expect, it } from 'vitest';
import { isStopCut } from '../../src/backend/stopCut';
import { runStoppable, tokenHolder } from '../../src/backend/signInToken';
import { endModelWork } from '../../src/host/modelShutdown';
import { HOST_STOPPING } from '../../src/backend/compose';

it('marks a sign-in wait that shutdown releases as the stop\'s cut, not as a signed-out failure', async () => {
  const holder = tokenHolder({ waitMs: 60_000, token: 'old' });
  const closing = new AbortController();
  const caller = new AbortController();
  const waiting = holder.withRequest(AbortSignal.any([caller.signal, closing.signal]), () => runStoppable(async () => {
    holder.refused('old');
    return holder.get();
  })).catch((error: unknown) => error);
  await endModelWork({
    signin: { close: () => undefined },
    holder,
    finishRenewal: async () => undefined,
    stopHost: () => closing.abort(new Error(HOST_STOPPING)),
  });
  const error = await waiting;
  expect(error).toMatchObject({ code: 'unreachable', signedOut: true });
  expect(isStopCut(error)).toBe(true);
});

it('fires the stop first and still waits for the renewal', async () => {
  const order: string[] = [];
  await endModelWork({
    signin: { close: () => order.push('close') },
    holder: { giveUp: () => order.push('giveUp') },
    finishRenewal: async () => { order.push('renewal'); },
    stopHost: () => order.push('stop'),
  });
  expect(order).toContain('renewal');
  expect(order.indexOf('stop')).toBeLessThan(order.indexOf('close'));
});
