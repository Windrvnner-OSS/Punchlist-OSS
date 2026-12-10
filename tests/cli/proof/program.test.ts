import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test, TestRunner, vi } from 'vitest';
import { processTimeout } from '../../deadlines';
import { profile, proofWait, until } from './program';

const fakeChild = vi.hoisted(() => ({ kill: () => {} }));

vi.mock('../../../src/backend/officeProcess', () => ({
  killTree: async () => {
    fakeChild.kill();
    return null;
  },
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  // Keep the 60-second proof on a virtual clock without substituting the deadline logic.
  spawn: (_file: string, argv: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const runtime = Number(argv[2]);
    const finish = Number.isFinite(runtime) ? setTimeout(() => {
      child.stdout.write('done');
      child.emit('close', 0, null);
    }, runtime) : undefined;
    fakeChild.kill = () => {
      clearTimeout(finish);
      child.emit('close', null, 'SIGKILL');
    };
    return child;
  },
}));

function useProofClock(timeout?: number) {
  const task = TestRunner.getCurrentTest();
  const started = task?.result?.startTime;
  if (task && timeout !== undefined) {
    vi.spyOn(TestRunner, 'getCurrentTest').mockReturnValue({ ...task, timeout });
  }
  expect(started).toBeDefined();
  vi.useFakeTimers();
  vi.setSystemTime(started!);
}

test('a 30-second command can finish inside a 60-second proof', async () => {
  useProofClock(processTimeout);
  try {
    const result = profile('punchlist.mjs', 'proof').run(['--approve', '30000'])
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toEqual({ code: 0, stdout: 'done', stderr: '' });
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

test('a hung command uses the remaining proof time and reports its name before the deadline', async () => {
  useProofClock(processTimeout);
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    const result = profile('punchlist.mjs', 'proof').run(['--approve', 'never'])
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(48_500);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toBe('still waiting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([result, Promise.resolve('still waiting')])).toMatchObject({
      message: 'Timed out waiting for the CLI command --approve to exit',
    });
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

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
