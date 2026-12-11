// @vitest-environment node
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run, StillRunning } from '../../src/backend/officeProcess';
import { installErrorNotes } from '../../src/ports/errorNotes';

vi.unmock('../../src/backend/officeProcess');
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));
vi.mock('../../src/backend/ownedCommand', () => ({
  ownedCommand: (file: string, args: string[]) => ({ file, args, detached: true }),
}));

const taskkill = 'C:\\Windows\\System32\\taskkill.exe /pid 123 /T /F';
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  vi.stubEnv('SystemRoot', 'C:\\Windows');
});
afterEach(() => {
  installErrorNotes(undefined);
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  vi.useRealTimers();
});

function officeHandles() {
  const launcher = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => true) });
  const helper = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
  return { launcher, helper };
}

function startOffice() {
  const { launcher, helper } = officeHandles();
  vi.mocked(spawn)
    .mockReturnValueOnce(launcher as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(helper as unknown as ReturnType<typeof spawn>);
  const log = vi.fn();
  installErrorNotes(log);
  const failure = vi.fn();
  const completion = run('office', [], 10).catch(failure);
  return { launcher, helper, log, failure, completion };
}

it('launches taskkill through the Office transport without a raw spawn', async () => {
  const { launcher, helper } = officeHandles();
  const transport = {
    spawn: () => launcher as unknown as ReturnType<typeof spawn>,
    spawnTaskkill: vi.fn(() => helper as unknown as ReturnType<typeof spawn>),
    stopGroup: vi.fn(() => null),
    stopHandle: vi.fn(() => true),
  };
  const failure = vi.fn();
  const completion = run('office', [], 10, transport).catch(failure);
  await vi.advanceTimersByTimeAsync(10);
  expect(transport.spawnTaskkill).toHaveBeenCalledExactlyOnceWith(
    'C:\\Windows\\System32\\taskkill.exe', ['/pid', '123', '/T', '/F'],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  expect(spawn).not.toHaveBeenCalled();
  expect(transport.stopHandle).toHaveBeenCalledExactlyOnceWith(launcher);
  expect(failure).toHaveBeenCalledExactlyOnceWith(expect.any(StillRunning));
  await completion;
});

it('signals the launcher and quarantines the profile at the deadline when both processes are stuck', async () => {
  const { launcher, helper, failure, completion } = startOffice();
  await vi.advanceTimersByTimeAsync(9);
  expect(failure).not.toHaveBeenCalled();
  expect(launcher.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(failure).toHaveBeenCalledWith(expect.any(StillRunning));
  expect(launcher.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(helper.kill).not.toHaveBeenCalled();
  await completion;
});

it.each(['start', 'exit'])('logs the exact late helper %s failure', async (kind) => {
  const { launcher, helper, log, failure, completion } = startOffice();
  await vi.advanceTimersByTimeAsync(10);
  await completion;
  launcher.emit('exit', null, 'SIGKILL');
  const stderr = '  Access denied, été\r\n';
  if (kind === 'start') {
    helper.emit('error', new Error('spawn ENOENT'));
  } else {
    helper.stderr.write(stderr);
    helper.emit('close', 5, null);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(launcher.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  const diagnostic = kind === 'start' ? `${taskkill}: spawn ENOENT` : `${taskkill} exit 5: ${stderr}`;
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(diagnostic) }));
  expect(failure).toHaveBeenCalledExactlyOnceWith(expect.any(StillRunning));
});

it('keeps the profile quarantined when helper success arrives after the deadline', async () => {
  const { launcher, helper, failure, completion } = startOffice();
  await vi.advanceTimersByTimeAsync(10);
  helper.emit('close', 0, null);
  launcher.emit('exit', null, 'SIGKILL');
  await completion;
  expect(failure).toHaveBeenCalledExactlyOnceWith(expect.any(StillRunning));
});

it.each(['emits', 'throws', 'returns false'])(
  'keeps both diagnostics and quarantines the profile when the direct kill %s',
  async (kind) => {
    const { launcher, helper, log, failure, completion } = startOffice();
    const directError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    launcher.kill.mockImplementation(() => {
      if (kind === 'throws') throw directError;
      if (kind === 'emits') launcher.emit('error', directError);
      return false;
    });
    await vi.advanceTimersByTimeAsync(10);
    const stderr = '  Access denied, été\r\n';
    helper.stderr.write(stderr);
    helper.emit('close', 5, null);
    await vi.advanceTimersByTimeAsync(0);
    await completion;
    expect(failure).toHaveBeenCalledExactlyOnceWith(expect.any(StillRunning));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining(`${taskkill} exit 5: ${stderr}`),
    }));
    if (kind === 'returns false') {
      expect(failure.mock.calls[0][0].cause.message).toContain('SIGKILL returned false');
    } else {
      expect(failure.mock.calls[0][0].cause.cause).toBe(directError);
    }
  },
);
