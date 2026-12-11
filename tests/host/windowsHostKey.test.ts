// @vitest-environment node
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import type { ToolExecFile } from '../../src/backend/toolProcess';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Done = (error: Error | null, stdout: string) => void;
const run = vi.hoisted(() => ({ done: undefined as undefined | ((d: Done) => void) }));

vi.mock('../../src/backend/toolProcess', () => ({
  execFile: (_program: string, _args: string[], _options: unknown, done: Done) => {
    run.done?.(done);
    return { stdin: { on: () => undefined, end: () => undefined } };
  },
}));

import { windowsHostKey } from '../../src/host/windowsHostKey';

function failWith(error: Error) {
  run.done = (done) => queueMicrotask(() => done(error, 'SECRET-OUTPUT'));
}

async function reason() {
  vi.stubEnv('SystemRoot', 'C:\\Windows');
  const outcome = await windowsHostKey('Unprotect', 'install', Buffer.from('k')).catch((e: Error) => e);
  return outcome as Error;
}

afterEach(() => {
  run.done = undefined;
  vi.unstubAllEnvs();
});

describe('Windows host key failures', () => {
  it('keeps the exit code but not the subprocess output', async () => {
    failWith(Object.assign(new Error('Command failed: x\nSECRET-STDERR'), { code: 3 }));
    const error = await reason();
    expect(error.message).toContain('exit code 3');
    expect(error.message).not.toContain('SECRET');
  });

  it('keeps the signal and the timeout', async () => {
    failWith(Object.assign(new Error('boom SECRET'), { signal: 'SIGTERM', killed: true }));
    const error = await reason();
    expect(error.message).toContain('signal SIGTERM');
    expect(error.message).toContain('timed out');
    expect(error.message).not.toContain('SECRET');
  });

  it('does not call an abort or an output overflow a start failure', async () => {
    failWith(Object.assign(new Error('aborted SECRET'), { code: 'ABORT_ERR' }));
    const error = await reason();
    expect(error.message).toContain('error ABORT_ERR');
    expect(error.message).not.toContain('start failure');
  });

  it('keeps the start failure code', async () => {
    failWith(Object.assign(new Error('spawn x ENOENT SECRET'), { code: 'ENOENT' }));
    const error = await reason();
    expect(error.message).toContain('ENOENT');
    expect(error.message).not.toContain('SECRET');
  });
});

it('writes key input on stdin and preserves abort, caps and decoded output at the launch seam', async () => {
  vi.stubEnv('SystemRoot', 'C:\\Windows');
  const controller = new AbortController();
  const stdin = new PassThrough();
  const end = vi.spyOn(stdin, 'end');
  const launch = vi.fn<ToolExecFile>((_file, _args, _options, done) => {
    queueMicrotask(() => done(null, 'b3V0', ''));
    return Object.assign(new ChildProcess(), { stdin });
  });
  try {
    const output = await windowsHostKey('Protect', 'install', Buffer.from('in'), controller.signal, launch);
    expect(output.toString()).toBe('out');
    expect(end).toHaveBeenCalledWith('install\naW4=\n');
    expect(launch.mock.calls[0][2]).toMatchObject({
      signal: controller.signal, timeout: 15_000, maxBuffer: 5_464, windowsHide: true,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
