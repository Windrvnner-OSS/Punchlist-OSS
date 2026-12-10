// An error ignored on purpose is kept in the failure log, so a person can read what it said.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
const debug = vi.hoisted(() => ({ failureLog: true }));

vi.mock('../../src/control', async (original) => {
  const real = await original<typeof import('../../src/control')>();
  return { ...real, control: { ...real.control, debug } };
});

import { errorNotesTo } from '../../src/backend/errorNotesToLog';
import { sweepAtStart } from '../../src/backend/startSweep';
import { ok } from '../../src/domain/result';
import { installErrorNotes, noted } from '../../src/ports/errorNotes';
import type { FailureLine, FailureLog } from '../../src/ports';

afterEach(() => {
  installErrorNotes(undefined);
  debug.failureLog = true;
});

describe('errorNotesTo', () => {
  it('keeps what was being done and the whole error chain as one failure line', () => {
    const lines: FailureLine[] = [];
    const log: FailureLog = { record: (line) => { lines.push(line); return ok(undefined); }, read: () => lines };
    installErrorNotes(errorNotesTo(log, () => '2026-01-02T03:04:05.000Z'));
    noted(new Error('outer', { cause: new Error('inner') }), 'removing a temporary file');
    expect(lines).toEqual([
      { at: '2026-01-02T03:04:05.000Z', what: 'removing a temporary file', id: 'ignored', cause: 'outer: inner' },
    ]);
  });

  it('throws why a note could not be kept, so noted says so on stderr', () => {
    const failure = {
      kind: 'failed', message: 'Could not append the failure log', cause: 'ENOSPC: disk full',
    } as const;
    const log: FailureLog = {
      record: () => ({ ok: false, error: failure }),
      read: () => [],
    };
    const keep = errorNotesTo(log, () => 'now');
    expect(() => keep({ what: 'tidying', text: 'boom' })).toThrow(expect.objectContaining({ cause: failure }));
  });

  it('writes the note to stderr when the failure log is switched off', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    debug.failureLog = false;
    try {
      const lines: FailureLine[] = [];
      errorNotesTo({ record: (line) => { lines.push(line); return ok(undefined); }, read: () => lines })(
        { what: 'tidying', text: 'boom' },
      );
      expect(lines).toEqual([]);
      expect(String(stderr.mock.calls[0]?.[0])).toBe('tidying: boom\n');
    } finally {
      stderr.mockRestore();
    }
  });

  it('does not end the process when stderr is a closed pipe that reports EPIPE', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    debug.failureLog = false;
    errorNotesTo({ record: () => ok(undefined), read: () => [] })({ what: 'tidying', text: 'boom' });
    stderr.mockRestore();
    const closed = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => process.stderr.emit('error', closed)).not.toThrow();
  });
});

it('keeps the startup sweep failure when model failure logging is off', async () => {
  debug.failureLog = false;
  const where = fs.realpathSync.native(process.cwd());
  const error = new Error('Cannot inspect leftovers', { cause: new Error('EIO: read failed') });
  const readdir = vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(error).mockResolvedValue([]);
  const lines: FailureLine[] = [];
  try {
    await sweepAtStart({
      localPath: where, workPath: where, sharedPath: `${where}.team`, installId: 'install',
      failures: {
        record: (line) => {
          lines.push(line);
          return ok(undefined);
        },
        read: () => lines,
      },
      clock: () => 'now', stop: new AbortController().signal,
    });
    expect(lines).toEqual([
      { at: 'now', what: 'sweep leftovers', id: where, cause: 'Cannot inspect leftovers: EIO: read failed' },
    ]);
  } finally {
    readdir.mockRestore();
  }
});
