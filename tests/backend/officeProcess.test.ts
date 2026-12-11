// @vitest-environment node
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run, StillRunning } from '../../src/backend/officeProcess';
import { installErrorNotes } from '../../src/ports/errorNotes';

vi.unmock('../../src/backend/officeProcess');
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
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

async function startOffice() {
  const launcher = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => true) });
  const helper = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
  vi.mocked(spawn)
    .mockReturnValueOnce(launcher as unknown as ReturnType<typeof spawn>)
    .mockReturnValueOnce(helper as unknown as ReturnType<typeof spawn>);
  const log = vi.fn();
  installErrorNotes(log);
  const failure = vi.fn();
  const completion = run('office', [], 10).catch(failure);
  await vi.advanceTimersByTimeAsync(10);
  return { launcher, helper, log, failure, completion };
}

it('quarantines the profile without waiting for a stuck helper when the launcher exits', async () => {
  const { launcher, helper, log, failure, completion } = await startOffice();
  expect(failure).not.toHaveBeenCalled();
  launcher.emit('exit', 0, null);
  await vi.advanceTimersByTimeAsync(0);
  expect(failure).toHaveBeenCalledWith(expect.any(StillRunning));
  await completion;
  expect(helper.kill).not.toHaveBeenCalled();
  helper.emit('error', new Error('late taskkill error'));
  await vi.advanceTimersByTimeAsync(0);
  expect(log).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining(`${taskkill}: late taskkill error`),
  }));
  expect(launcher.kill).not.toHaveBeenCalled();
});

it.each(['start', 'exit'])('falls back to the launcher and logs the exact helper %s failure', async (kind) => {
  const { launcher, helper, log, failure, completion } = await startOffice();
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
  expect(failure).not.toHaveBeenCalled();
  launcher.emit('exit', null, 'SIGKILL');
  await completion;
  expect(failure).toHaveBeenCalledWith(expect.any(StillRunning));
});

it('quarantines the profile when taskkill reports that the process was not found', async () => {
  const { launcher, helper, log, failure, completion } = await startOffice();
  const stderr = 'ERROR: The process was not found.\r\n';
  helper.stderr.write(stderr);
  helper.emit('close', 128, null);
  await vi.advanceTimersByTimeAsync(0);
  launcher.emit('exit', 0, null);
  await completion;
  expect(failure).toHaveBeenCalledWith(expect.any(StillRunning));
  expect(launcher.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(log).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining(`${taskkill} exit 128: ${stderr}`),
  }));
});

it('requires launcher exit even after successful tree delivery', async () => {
  const { launcher, helper, failure, completion } = await startOffice();
  helper.emit('close', 0, null);
  await vi.advanceTimersByTimeAsync(0);
  expect(failure).not.toHaveBeenCalled();
  launcher.emit('exit', null, 'SIGKILL');
  await completion;
  expect(failure).toHaveBeenCalledWith(expect.objectContaining({ message: 'it took too long' }));
  expect(failure.mock.calls[0][0]).not.toBeInstanceOf(StillRunning);
});

it.each(['emits', 'throws', 'returns false'])(
  'keeps both diagnostics and quarantines the profile when the direct kill %s',
  async (kind) => {
    const { launcher, helper, log, failure, completion } = await startOffice();
    const directError = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    launcher.kill.mockImplementation(() => {
      if (kind === 'throws') throw directError;
      if (kind === 'emits') launcher.emit('error', directError);
      return false;
    });
    const stderr = '  Access denied, été\r\n';
    helper.stderr.write(stderr);
    helper.emit('close', 5, null);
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

it.each([false, true])('quarantines on launcher error before exit (helper confirmed: %s)', async (confirmed) => {
  const { launcher, helper, failure, completion } = await startOffice();
  if (confirmed) {
    helper.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(0);
  }
  const error = new Error('launcher error during stop');
  launcher.emit('error', error);
  await completion;
  expect(failure).toHaveBeenCalledExactlyOnceWith(expect.any(StillRunning));
  expect(failure.mock.calls[0][0].cause.cause).toBe(error);
  if (!confirmed) helper.emit('close', 0, null);
});
