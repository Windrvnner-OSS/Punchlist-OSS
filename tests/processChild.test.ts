import { installErrorNotes } from '../src/ports/errorNotes';
import { expect, test, vi } from 'vitest';
import { waitForStep } from './deadlines';
import { deferred } from './fixtures/deferred';
import {
  admitChild, type ChildPhases, waitBefore, watchChild, withProcessWorkLimitForTest,
} from './processChildLadder';
import { atProcessEntry } from './setup/processLaunchContext';

function fakePhases(): ChildPhases {
  return {
    clock: {
      now: () => Date.now(),
      schedule(run, ms) {
        expect(Number.isInteger(ms) && ms > 0).toBe(true);
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
    },
    outerBy: 2_000,
    workBy: 1_000,
    hardBy: 1_750,
  };
}

test('a fractional remainder is floored or already exhausted', () => {
  const clock = { ...fakePhases().clock, now: () => 10.5 };
  expect(waitBefore(clock, 12)).toBe(1);
  expect(waitBefore(clock, 11)).toBeUndefined();
  expect(waitBefore(clock, Number.POSITIVE_INFINITY)).toBeUndefined();
});

test.each([
  ['hard delivery', true],
  ['child close', false],
] as const)('stop settles when %s stalls', async (phase, closes) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    const fallback = vi.fn();
    const dispose = vi.fn();
    const hard = vi.fn(() => closes ? new Promise<null>(() => {}) : Promise.resolve(null));
    const ladder = watchChild('approval child', fakePhases(), {
      hard, fallback, request: vi.fn(), dispose, captured: () => '\nlast output',
    });
    ladder.arm();
    const stopped = ladder.stop('hard', 'approval stop');
    const outcome = expect(stopped).rejects.toThrow(
      new RegExp(`Unconfirmed shutdown for approval stop: ${phase}[\\s\\S]*last output`),
    );
    expect(ladder.stop('hard', 'second request')).toBe(stopped);
    if (closes) ladder.close({ code: 0 });
    await vi.advanceTimersByTimeAsync(1_749);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hard).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(closes ? 1 : 0);
    await outcome;
  } finally {
    vi.useRealTimers();
  }
});

test('watchdog remains armed even if nobody awaits the child', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    const hard = vi.fn(async () => null);
    const dispose = vi.fn();
    const ladder = watchChild('ignored child', fakePhases(), {
      hard, fallback: vi.fn(), request: vi.fn(), dispose, captured: () => '',
    });
    ladder.arm();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hard).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    ladder.close({ code: 0 });
    await expect(ladder.result).rejects.toThrow('Timed out waiting for ignored child');
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test('the real child watchdog fires while global timers are fake', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await atProcessEntry({ kind: 'test', label: 'watchdog probe', timeout: 5_000, approved: true }, () =>
      withProcessWorkLimitForTest(20, async () => {
        const fired = deferred<void>();
        const ladder = watchChild('watchdog probe', admitChild('watchdog probe'), {
          hard: async () => {
            fired.resolve();
            return null;
          },
          fallback: vi.fn(), request: vi.fn(), dispose: vi.fn(), captured: () => '',
        });
        ladder.arm();
        try {
          await waitForStep(fired.promise, 'real child watchdog', 1_000);
        } finally {
          ladder.close({ code: 0 });
        }
        await expect(ladder.result).rejects.toThrow('Timed out waiting for watchdog probe');
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

test('late delivery and child errors are noted without replacing the original abort', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const notes = vi.fn();
  installErrorNotes(notes);
  try {
    const abort = new Error('original abort');
    let rejectKill!: (error: Error) => void;
    const hard = vi.fn(() => new Promise<null>((_resolve, reject) => { rejectKill = reject; }));
    const dispose = vi.fn();
    const request = vi.fn();
    const ladder = watchChild('late child', fakePhases(), {
      hard, request, fallback: vi.fn(), dispose, captured: () => '',
    });
    ladder.arm();
    await vi.advanceTimersByTimeAsync(900);
    const stop = ladder.stop('sigint', 'interruption', abort);
    expect(request).toHaveBeenCalledExactlyOnceWith('sigint');
    await vi.advanceTimersByTimeAsync(850);
    await stop;
    await expect(ladder.result).rejects.toBe(abort);
    expect(dispose).toHaveBeenCalledTimes(1);
    rejectKill(new Error('late delivery rejection'));
    ladder.close({ code: 0 });
    ladder.error(new Error('late child event'));
    await Promise.resolve();
    expect(notes.mock.calls.map(([note]) => note.text)).toEqual([
      expect.stringContaining('Unconfirmed shutdown'),
      'late child event',
      'late delivery rejection',
    ]);
    expect(ladder.stop('hard', 'duplicate')).toBe(stop);
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally {
    installErrorNotes(undefined);
    vi.useRealTimers();
  }
});

test('an exited launcher with open pipes gets only a short close grace after hard delivery', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    const dispose = vi.fn();
    const ladder = watchChild('pipe holder', fakePhases(), {
      hard: async () => null, fallback: vi.fn(), request: vi.fn(), dispose, captured: () => '\npartial output',
    });
    ladder.arm();
    // The result must settle even though the inherited pipe never produces a close event.
    ladder.launcherExited();
    const outcome = ladder.stop('hard', 'pipe holder').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(249);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await outcome).toMatchObject({
      message: expect.stringMatching(/pipe holder.*descendant may still hold the pipes/),
    });
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  [true, 'launch -900ms, first stdout -700ms, exit -300ms, close +50ms'],
  [false, 'launch -900ms, first stdout not observed, exit +50ms, close +50ms'],
] as const)('a work timeout reports process timing (early stdout: %s)', async (printed, events) => {
  vi.useFakeTimers();
  vi.setSystemTime(100);
  try {
    const ladder = watchChild('proof command', fakePhases(), {
      hard: async () => null, fallback: vi.fn(), request: vi.fn(), dispose: vi.fn(),
      captured: () => printed ? '\nreply' : '',
    });
    ladder.arm();
    await vi.advanceTimersByTimeAsync(200);
    if (printed) ladder.stdoutReceived();
    await vi.advanceTimersByTimeAsync(400);
    if (printed) ladder.launcherExited();
    await vi.advanceTimersByTimeAsync(350);
    if (!printed) ladder.launcherExited();
    ladder.close({ code: 0 });
    await expect(ladder.result).rejects.toThrow(events);
    if (printed) await expect(ladder.result).rejects.toThrow('reply');
  } finally {
    vi.useRealTimers();
  }
});
