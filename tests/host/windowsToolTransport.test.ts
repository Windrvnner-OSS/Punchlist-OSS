import { ChildProcess, execFile, execFileSync } from 'node:child_process';
import type { ToolExecFile } from '../../src/backend/toolProcess';
import { describe, expect, it, vi } from 'vitest';
import { syncedFolders } from '../../src/host/platform';
import { restrictPipeToCurrentUser } from '../../src/host/windowsPipeAccess';

describe('Windows tool launch seams', () => {
  it('defaults to the native Node runners outside the test transport', async () => {
    const native = await vi.importActual<typeof import('../../src/backend/toolProcess')>(
      '../../src/backend/toolProcess',
    );
    expect(native.execFile).toBe(execFile);
    expect(native.execFileSync).toBe(execFileSync);
  });

  it('keeps ACL failure output and the original callback error', async () => {
    const failure = Object.assign(new Error('command failed'), { code: 3, cmd: 'powershell.exe' });
    const launch = vi.fn<ToolExecFile>((_file, _args, _options, done) => {
      queueMicrotask(() => done(failure, '', 'Access denied'));
      return new ChildProcess();
    });
    const restriction = restrictPipeToCurrentUser('\\\\.\\pipe\\fixture', launch);
    await expect(restriction).rejects.toMatchObject({
      message: 'Restricting the local pipe to the current user failed (exit code 3): Access denied',
      cause: failure,
    });
    expect(failure).toMatchObject({ stdout: '', stderr: 'Access denied' });
    expect(launch.mock.calls[0][2]).toMatchObject({
      env: { PUNCHLIST_PIPE_NAME: 'fixture' }, timeout: 15_000, windowsHide: true,
    });
  });

  it('parses real registry output and keeps unrelated callback failures', async () => {
    const launch = vi.fn<ToolExecFile>((_file, _args, _options, done) => {
      queueMicrotask(() => done(null, '    MountPoint    REG_SZ    C:\\Team\r\n', ''));
      return new ChildProcess();
    });
    await expect(syncedFolders('win32', undefined, launch)).resolves.toEqual(['C:\\Team']);
    const failure = Object.assign(new Error('registry access denied'), { code: 1, cmd: 'reg' });
    launch.mockImplementation((_file, _args, _options, done) => {
      queueMicrotask(() => done(failure, '', 'registry access denied'));
      return new ChildProcess();
    });
    await expect(syncedFolders('win32', undefined, launch)).rejects.toMatchObject({ cause: failure });
  });
});
