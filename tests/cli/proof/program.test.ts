import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test, TestRunner, vi } from 'vitest';
import { processTimeout } from '../../deadlines';
import { runChild, startChild } from '../../processChild';
import { withProcessWorkClockForTest } from '../../processChildLadder';
import { processDeadlines } from '../../setup/processDeadlines';
import { profile, proofWait, until } from './program';
import { startCli } from '../../host/cliProofStopKit';

const fakeChild = vi.hoisted(() => ({
  kill: () => {}, disposed: false, launches: 0, status: undefined as number | 'stall' | undefined,
  taskkill: [] as string[], helperDisposed: false, fallback: 0,
}));


vi.mock('../../../src/backend/officeProcess', async (load) => {
  const actual = await load<typeof import('../../../src/backend/officeProcess')>();
  const killTree: typeof actual.killTree = async (pid, invoke) => {
    if (fakeChild.status !== undefined) return actual.killTree(pid, invoke);
    fakeChild.kill();
    return null;
  };
  return { ...actual, killTree };
});

// The native owner uses captured launchers, so supply the fake handle at the owner's launch seam.
vi.mock('../../processChildGuardOwner', async (load) => {
  const actual = await load<typeof import('../../processChildGuardOwner')>();
  const nativeOwnedLaunch: typeof actual.nativeOwnedLaunch = (_operation, file, argv, _options, _phases, attach) =>
    attach(fakeSpawn(file, argv) as unknown as ChildProcess);
  return { ...actual, nativeOwnedLaunch };
});

// The fake PID never identifies a real process group.
vi.mock('../../processChildGuardGroup', () => ({ captureOwnedGroup: () => undefined }));

function fakeSpawn(file: string, argv: string[]) {
  fakeChild.launches++;
  fakeChild.disposed = false;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: 1, stdin, stdout, stderr, stdio: [stdin, stdout, stderr], connected: false,
    unref: () => { fakeChild.disposed = true; },
  });
  if (file.endsWith('taskkill.exe')) {
    fakeChild.taskkill = [file, ...argv];
    child.unref = () => { fakeChild.helperDisposed = true; };
    if (fakeChild.status !== 'stall') {
      setTimeout(() => {
        if (fakeChild.status === 0) fakeChild.kill();
        else stderr.write(fakeChild.status === 128 ? 'ERROR: The process was not found.' : 'permission denied');
        child.emit('close', fakeChild.status, null);
      }, 1);
    }
    return Object.assign(child, { kill: () => {
      fakeChild.fallback++;
      child.emit('exit', null, 'SIGKILL');
      child.emit('close', null, 'SIGKILL');
    } });
  }
  const runtime = Number(argv[2]);
  const finish = Number.isFinite(runtime) ? setTimeout(() => {
    child.emit('exit', 0, null);
    child.stdout.write('done');
    child.stderr.write('tail');
    setTimeout(() => child.emit('close', 0, null), 1);
  }, runtime) : undefined;
  fakeChild.kill = () => {
    clearTimeout(finish);
    child.emit('close', null, 'SIGKILL');
  };
  return Object.assign(child, { kill: () => {
    fakeChild.fallback++;
    fakeChild.kill();
  } });
}

function useProofClock() {
  const started = TestRunner.getCurrentTest()?.result?.startTime;
  expect(started).toBeDefined();
  vi.useFakeTimers();
  vi.setSystemTime(started!);
}

async function onWorkClock(run: () => Promise<void>) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const clock = {
    now: () => Date.now() + 0.5,
    schedule(run: () => void, milliseconds: number) {
      expect(Number.isInteger(milliseconds) && milliseconds > 0).toBe(true);
      const timer = setTimeout(run, milliseconds);
      return () => clearTimeout(timer);
    },
  };
  try {
    await withProcessWorkClockForTest(clock, run);
  } finally {
    vi.useRealTimers();
  }
}

const approval = (runtime: string) => ({
  name: 'approval command', file: 'punchlist.mjs', args: ['unused', '--approve', runtime],
});

test('a 30-second command can finish inside a 60-second proof', async () => {
  await onWorkClock(async () => {
    const result = runChild(approval('30000'));
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await result).toEqual({ code: 0, signal: null, stdout: 'done', stderr: 'tail' });
  });
}, processTimeout);

test('a named late poll expires its stalled child before the outer deadline', async () => {
  await onWorkClock(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    const first = runChild(approval('1000'));
    await vi.advanceTimersByTimeAsync(1_001);
    expect((await first).code).toBe(0);
    const outcome = until('approval status to finish', () => runChild(approval('never')), () => false)
      .then(() => 'unexpected success', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(26_000);
    expect(fakeChild.disposed).toBe(true);
    expect(await Promise.race([outcome, Promise.resolve('still pending')])).toContain('approval status to finish');
  });
}, processTimeout);

test('a second command cannot spawn once the inherited work interval is exhausted', async () => {
  await onWorkClock(async () => {
    const first = startChild(approval('1000'));
    await vi.advanceTimersByTimeAsync(1_001);
    expect((await first.result).code).toBe(0);
    await vi.advanceTimersByTimeAsync(58_500);
    const launches = fakeChild.launches;
    expect(() => startChild(approval('never'))).toThrow('No process work time remains for approval command');
    expect(fakeChild.launches).toBe(launches);
  });
}, processTimeout);

test('the profile denies exhausted work before starting another CLI command', async () => {
  await onWorkClock(async () => {
    await vi.advanceTimersByTimeAsync(59_500);
    const launches = fakeChild.launches;
    const result = profile('punchlist.mjs', 'unused').run(['--approve', '1000'])
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_010);
    expect(fakeChild.launches).toBe(launches);
    expect(await result).toMatchObject({
      message: 'No process work time remains for the CLI command --approve to exit',
    });
  });
}, processTimeout);

test('the stop kit denies exhausted work before starting another CLI command', async () => {
  await onWorkClock(async () => {
    await vi.advanceTimersByTimeAsync(59_500);
    const launches = fakeChild.launches;
    expect(() => startCli({ home: 'unused' }, 'punchlist.mjs', {}, '--approve')).toThrow(
      'No process work time remains for the CLI command --approve to exit',
    );
    expect(fakeChild.launches).toBe(launches);
  });
}, processTimeout);

test('the proof wait fits the outer test deadline in whole milliseconds', () => {
  useProofClock();
  try {
    expect(proofWait('stop host').timeout).toBe(4_000);
  } finally {
    vi.useRealTimers();
  }
});

const roomSteps = ['the second room to be indexed', 'indexing to settle'];

test.each(roomSteps)('%s reports before the proof deadline', async (step) => {
  useProofClock();
  try {
    const result = until(step, async () => ({ files: 3 }), () => false).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
      message: expect.stringContaining(step),
    });
  } finally {
    vi.useRealTimers();
  }
});

test('a stalled status command cannot hide the name of the wait', async () => {
  useProofClock();
  try {
    const result = until('the linked log to finish updating', () => new Promise(() => {}), () => false)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
      message: expect.stringContaining('the linked log to finish updating'),
    });
  } finally {
    vi.useRealTimers();
  }
});

async function onWindowsTransport(status: number | 'stall', run: () => Promise<void>) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  vi.stubEnv('SystemRoot', 'C:\\Windows');
  fakeChild.status = status;
  fakeChild.helperDisposed = false;
  fakeChild.fallback = 0;
  try {
    await onWorkClock(run);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    vi.unstubAllEnvs();
    fakeChild.status = undefined;
  }
}

test('managed taskkill accepts status 0 and uses the real command description', async () => {
  await onWindowsTransport(0, async () => {
    const child = startChild(approval('never'));
    const stop = child.stop('hard');
    await vi.advanceTimersByTimeAsync(2);
    await stop;
    expect(fakeChild.taskkill).toEqual(['C:\\Windows\\System32\\taskkill.exe', '/pid', '1', '/T', '/F']);
    expect(fakeChild.helperDisposed).toBe(true);
    expect(fakeChild.fallback).toBe(0);
  });
}, processTimeout);

test.each([
  { status: 5, stderr: 'permission denied' },
  { status: 128, stderr: 'ERROR: The process was not found.' },
])('managed taskkill keeps stderr and tries direct delivery on exit $status', async ({ status, stderr }) => {
  await onWindowsTransport(status, async () => {
    const child = startChild(approval('never'));
    const outcome = child.stop('hard').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2);
    expect(await outcome).toMatchObject({ cause: { message: `taskkill exit ${status}: ${stderr}` } });
    expect(fakeChild.helperDisposed).toBe(true);
    expect(fakeChild.fallback).toBe(1);
  });
}, processTimeout);

test('stalled taskkill is disposed at cutoff without launching another taskkill', async () => {
  await onWindowsTransport('stall', async () => {
    const launched = fakeChild.launches;
    const child = startChild(approval('never'));
    const outcome = child.stop('hard').catch((error: unknown) => ({
      error, helperWasDisposed: fakeChild.helperDisposed,
    }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await outcome).toMatchObject({
      error: { message: expect.stringContaining('hard delivery') },
      helperWasDisposed: true,
    });
    expect(fakeChild.helperDisposed).toBe(true);
    expect(fakeChild.fallback).toBe(2);
    expect(fakeChild.launches - launched).toBe(2);
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
