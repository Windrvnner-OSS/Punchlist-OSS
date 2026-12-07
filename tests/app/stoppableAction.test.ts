// @vitest-environment node
// #2009: `stoppable: true` on an action runs it under the stop scope of the request that calls it, so the model calls
// inside end when the caller's connection closes or the host starts to close. An unflagged action sees no stop.
import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineAction } from '../../src/app/action';
import { currentStopSignal, tokenHolder, withoutStopSignal } from '../../src/backend/signInToken';
import { ok, resultValue } from '../../src/domain/result';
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
