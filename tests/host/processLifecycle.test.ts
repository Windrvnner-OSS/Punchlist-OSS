// @vitest-environment node
// The host's one lifecycle owner (the host process lifecycle): signals, fatal errors, a bounded drain and the exit.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostLifecycle } from '../../src/host/processLifecycle';

const STOP_MS = 150_000;

/** A process that records its exit instead of ending the test run. */
function fakeProcess() {
  const events = new EventEmitter();
  const exits: number[] = [];
  return { events, exits, on: events.on.bind(events), exit: (code: number) => { exits.push(code); } };
}

function setup() {
  const host = fakeProcess();
  const logged: { event: string; detail?: Record<string, unknown> }[] = [];
  const log = { event: (event: string, detail?: Record<string, unknown>) => { logged.push({ event, detail }); } };
  const lifecycle = hostLifecycle({
    process: host, log, stopMs: STOP_MS, signals: ['SIGTERM', 'SIGINT', 'SIGHUP'],
  });
  const names = () => logged.map((line) => line.event);
  return { host, logged, lifecycle, names };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('a ready host', () => {
  it('runs its teardown once on a signal, logs it, and exits 0', async () => {
    const { host, lifecycle, names } = setup();
    const teardown = vi.fn(async () => undefined);
    lifecycle.begin();
    lifecycle.attach(teardown);
    lifecycle.ready();
    host.events.emit('SIGTERM', 'SIGTERM');
    await settle();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(expect.arrayContaining(['signal', 'stopped']));
    expect(host.exits).toEqual([0]);
  });

  it('answers SIGINT and SIGHUP the same way, and a stop request through the same teardown', async () => {
    for (const signal of ['SIGINT', 'SIGHUP']) {
      const { host, lifecycle } = setup();
      const teardown = vi.fn(async () => undefined);
      lifecycle.begin();
      lifecycle.attach(teardown);
      lifecycle.ready();
      host.events.emit(signal, signal);
      await settle();
      expect(host.exits, signal).toEqual([0]);
    }
    const { host, lifecycle } = setup();
    lifecycle.begin();
    lifecycle.attach(async () => undefined);
    lifecycle.ready();
    await lifecycle.shutdown();
    expect(host.exits).toEqual([0]);
  });

  it('runs one teardown however many times shutdown is asked for', async () => {
    const { lifecycle } = setup();
    const teardown = vi.fn(async () => undefined);
    lifecycle.begin();
    lifecycle.attach(teardown);
    lifecycle.ready();
    await Promise.all([lifecycle.shutdown(), lifecycle.shutdown()]);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('exits 1 at once on a second signal while the drain waits', async () => {
    const { host, lifecycle, names } = setup();
    lifecycle.begin();
    lifecycle.attach(() => new Promise<void>(() => undefined));
    lifecycle.ready();
    host.events.emit('SIGTERM', 'SIGTERM');
    await settle();
    expect(host.exits).toEqual([]);
    host.events.emit('SIGTERM', 'SIGTERM');
    expect(host.exits).toEqual([1]);
    expect(names()).toContain('secondSignal');
  });

  it('abandons a drain that never ends at the stop time, naming the step still pending', async () => {
    const { host, lifecycle, logged } = setup();
    lifecycle.begin();
    lifecycle.attach((step) => {
      step('the reply drain');
      return new Promise<void>(() => undefined);
    });
    lifecycle.ready();
    void lifecycle.shutdown();
    await vi.advanceTimersByTimeAsync(STOP_MS - 1);
    expect(host.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(host.exits).toEqual([1]);
    expect(logged.find((line) => line.event === 'stopTimeout')?.detail).toMatchObject({ step: 'the reply drain' });
  });

  it('keeps the error of a teardown that throws, and exits 1', async () => {
    const { host, lifecycle, logged } = setup();
    lifecycle.begin();
    lifecycle.attach(async () => {
      throw new Error('owner.close failed: EBUSY', { cause: new Error('socket busy') });
    });
    lifecycle.ready();
    await lifecycle.shutdown();
    expect(host.exits).toEqual([1]);
    expect(JSON.stringify(logged.find((line) => line.event === 'teardownFailed')))
      .toMatch(/owner\.close failed: EBUSY.*socket busy/);
  });
});

describe('a fatal error', () => {
  it('logs the whole error, drains like a stop, and exits 1', async () => {
    const { host, lifecycle, logged } = setup();
    const teardown = vi.fn(async () => undefined);
    lifecycle.begin();
    lifecycle.attach(teardown);
    lifecycle.ready();
    host.events.emit('uncaughtException', new Error('model failed', { cause: new Error('HTTP 429 from provider') }));
    await settle();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(host.exits).toEqual([1]);
    const fatal = JSON.stringify(logged.find((line) => line.event === 'fatal'));
    expect(fatal).toMatch(/model failed.*HTTP 429 from provider/);
  });

  it('logs a rejection that is not an error with its contents', async () => {
    const { host, lifecycle, logged } = setup();
    lifecycle.begin();
    lifecycle.attach(async () => undefined);
    lifecycle.ready();
    host.events.emit('unhandledRejection', { code: 'E_PROVIDER', model: 'model-id-1' });
    await settle();
    expect(JSON.stringify(logged.find((line) => line.event === 'fatal'))).toMatch(/E_PROVIDER.*model-id-1/);
  });

  it('exits 1 at once on a second fatal error during the drain', async () => {
    const { host, lifecycle } = setup();
    lifecycle.begin();
    lifecycle.attach(() => new Promise<void>(() => undefined));
    lifecycle.ready();
    host.events.emit('uncaughtException', new Error('first'));
    await settle();
    host.events.emit('unhandledRejection', new Error('second'));
    expect(host.exits).toEqual([1]);
  });
});

describe('a host that is starting', () => {
  it('holds a signal until the endpoint is owned, then drains', async () => {
    const { host, lifecycle } = setup();
    const teardown = vi.fn(async () => undefined);
    lifecycle.begin();
    host.events.emit('SIGTERM', 'SIGTERM');
    await settle();
    expect(teardown).not.toHaveBeenCalled();
    expect(host.exits).toEqual([]);
    lifecycle.attach(teardown);
    await settle();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(host.exits).toEqual([0]);
  });

  it('exits 1 at the stop bound when a held signal never finds the start finishing', async () => {
    const { host, lifecycle, logged } = setup();
    lifecycle.begin();
    lifecycle.step('starting the backend');
    host.events.emit('SIGTERM', 'SIGTERM');
    await vi.advanceTimersByTimeAsync(STOP_MS - 1);
    expect(host.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(host.exits).toEqual([1]);
    expect(logged.find((line) => line.event === 'stopTimeout')?.detail).toMatchObject({ step: 'starting the backend' });
  });

  it('counts one stop bound from the signal, not a second one from the moment the drain starts', async () => {
    const { host, lifecycle } = setup();
    lifecycle.begin();
    host.events.emit('SIGTERM', 'SIGTERM');
    await vi.advanceTimersByTimeAsync(STOP_MS - 20);
    lifecycle.attach(() => new Promise<void>(() => undefined));
    await vi.advanceTimersByTimeAsync(19);
    expect(host.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(host.exits).toEqual([1]);
  });

  it('exits 1 on a fatal error, as nothing is owned yet to drain', async () => {
    const { host, lifecycle, names } = setup();
    lifecycle.begin();
    host.events.emit('uncaughtException', new Error('cannot start'));
    await settle();
    expect(host.exits).toEqual([1]);
    expect(names()).toContain('fatal');
  });
});

describe('releasing after a failed start', () => {
  it('runs the one teardown without leaving; a signal meanwhile leaves at once, as a second signal does', async () => {
    const { host, lifecycle } = setup();
    let finish: () => void = () => undefined;
    const teardown = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    lifecycle.begin();
    lifecycle.attach(teardown);
    const released = lifecycle.release();
    host.events.emit('SIGTERM', 'SIGTERM');
    await settle();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(lifecycle.stopping()).toBe(true);
    expect(host.exits).toEqual([1]);
    finish();
    await released;
  });

  it('returns the drain a stop already started instead of running the teardown again', async () => {
    const { lifecycle } = setup();
    const teardown = vi.fn(async () => undefined);
    lifecycle.begin();
    lifecycle.attach(teardown);
    void lifecycle.shutdown(0);
    await lifecycle.release();
    await settle();
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('does not exit when nothing disturbs it', async () => {
    const { host, lifecycle } = setup();
    lifecycle.begin();
    lifecycle.attach(async () => undefined);
    await lifecycle.release();
    expect(host.exits).toEqual([]);
  });

  it('is cut off at the stop deadline with the step it waits on', async () => {
    const { host, lifecycle, logged } = setup();
    lifecycle.begin();
    lifecycle.attach(async (step) => { step('closing the folder runtime'); await new Promise(() => undefined); });
    void lifecycle.release();
    await vi.advanceTimersByTimeAsync(STOP_MS + 1);
    expect(logged.find((line) => line.event === 'stopTimeout')?.detail).toMatchObject({
      step: 'closing the folder runtime',
    });
    expect(host.exits).toEqual([1]);
  });

  it('logs a teardown that throws and returns', async () => {
    const { host, lifecycle, logged } = setup();
    lifecycle.begin();
    lifecycle.attach(async () => { throw new Error('release failed'); });
    await lifecycle.release();
    expect(JSON.stringify(logged.find((line) => line.event === 'teardownFailed'))).toContain('release failed');
    expect(host.exits).toEqual([]);
  });
});
