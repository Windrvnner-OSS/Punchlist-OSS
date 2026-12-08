// @vitest-environment node
// #2009: `stoppable: true` on an action runs it under the stop scope of the request that calls it, so the model calls
// inside end when the caller's connection closes or the host starts to close. An unflagged action sees no stop.
import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineAction } from '../../src/app/action';
import { currentStopSignal, tokenHolder, withoutStopSignal } from '../../src/backend/signInToken';
import { fail, ok, resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture } from '../host/hostLifecycleHarness';

const seen = (name: string, stoppable?: true) => defineAction({
  name, description: 'records the stop signal it runs under', confirms: false, input: z.object({}), stoppable,
  run: async () => ok(currentStopSignal()),
});
const Flagged = seen('Flagged', true);
const Plain = seen('Plain');

async function started() {
  const host = resultValue(await startHost({
    ...fixture(), holder: tokenHolder({ waitMs: 0 }), storeServices: hostServices,
  }));
  const runAction = (action: typeof Flagged, connection: AbortSignal) => host.accept(async (runtime) => {
    const result = resultValue(await action.run(runtime.store, {}, 'hosted', connection));
    // the signal must be read while the request is open, so copy its state out
    return ok(result && { aborted: result.aborted, signal: result });
  }, connection);
  return { host, runAction };
}

it('gives a stoppable action a signal that aborts when its connection closes', async () => {
  const { host, runAction } = await started();
  try {
    const connection = new AbortController();
    const seenSignal = resultValue(await runAction(Flagged, connection.signal));
    expect(seenSignal?.aborted).toBe(false);
    connection.abort();
    expect(seenSignal?.signal.aborted).toBe(true);
  } finally {
    await host.close();
  }
});

it('aborts a stoppable action when the host starts to close, not only its connection', async () => {
  const { host, runAction } = await started();
  const connection = new AbortController();
  const seenSignal = resultValue(await runAction(Flagged, connection.signal));
  expect(seenSignal?.signal.aborted).toBe(false);
  const closing = host.close();
  expect(seenSignal?.signal.aborted).toBe(true);
  expect(connection.signal.aborted).toBe(false);
  await closing;
});

it('shows an unflagged action no stop signal', async () => {
  const { host, runAction } = await started();
  try {
    expect(resultValue(await runAction(Plain, new AbortController().signal))).toBeUndefined();
  } finally {
    await host.close();
  }
});

it('runs a stoppable action with no request scope as before, with no stop signal', async () => {
  const { store } = (await import('./dealKit')).make({});
  expect(resultValue(await Flagged.run(store, {}))).toBeUndefined();
});

it('clears the stop signal for work started under withoutStopSignal', async () => {
  const { host, runAction } = await started();
  try {
    const background = defineAction({
      name: 'Background', description: 'starts detached work', confirms: false, input: z.object({}), stoppable: true,
      run: async () => ok(withoutStopSignal(() => currentStopSignal())),
    });
    expect(resultValue(await runAction(background, new AbortController().signal))).toBeUndefined();
  } finally {
    await host.close();
  }
});

/** A model call cut by its request's stop: the connector reports the service not reached, as the backend passes on. */
const CutCall = defineAction({
  name: 'CutCall', description: 'waits on a model call that only its stop ends', confirms: false, input: z.object({}),
  stoppable: true,
  run: async () => {
    const stop = currentStopSignal();
    await new Promise((settle) => stop?.addEventListener('abort', settle, { once: true }));
    return fail({
      kind: 'unreachable', reason: 'stopped', message: 'Intelligence could not be reached.',
      cause: 'This call was aborted',
    });
  },
});

it('reports a stopped request as stopped with its reason, never as the service not reached', async () => {
  const { host } = await started();
  const connection = new AbortController();
  const running = host.accept((runtime) => CutCall.run(runtime.store, {}, 'hosted', connection.signal),
    connection.signal);
  await Promise.resolve();
  connection.abort(new Error('The caller went away'));
  expect(await running).toEqual({
    ok: false,
    error: { kind: 'failed', reason: 'stopped', message: 'The caller went away', cause: 'This call was aborted' },
  });
  await host.close();
});

it('keeps an unreachable service as it is when the request was not stopped', async () => {
  const { host } = await started();
  const Unreachable = defineAction({
    name: 'Unreachable', description: 'the service is down', confirms: false, input: z.object({}), stoppable: true,
    run: async () => fail({ kind: 'unreachable', message: 'Intelligence could not be reached.' }),
  });
  const result = await host.accept((runtime) => Unreachable.run(runtime.store, {}, 'hosted'),
    new AbortController().signal);
  expect(result).toEqual({ ok: false, error: { kind: 'unreachable', message: 'Intelligence could not be reached.' } });
  await host.close();
});
