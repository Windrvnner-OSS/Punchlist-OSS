// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

type Done = (error: Error | null, stdout: string) => void;
const run = vi.hoisted(() => ({ done: undefined as undefined | ((d: Done) => void) }));

vi.mock('node:child_process', () => ({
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
  process.env.SystemRoot = 'C:\\Windows';
  const outcome = await windowsHostKey('Unprotect', 'install', Buffer.from('k')).catch((e: Error) => e);
  return outcome as Error;
}

afterEach(() => {
  run.done = undefined;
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
