// A deliberately ignored error is still recorded, with the whole chain of what it said.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installErrorNotes, noted } from '../../src/ports/errorNotes';

afterEach(() => installErrorNotes(undefined));

describe('noted', () => {
  it('sends what was being done and the whole chain to the installed sink', () => {
    const notes: unknown[] = [];
    installErrorNotes((note) => notes.push(note));
    noted(new Error('outer', { cause: new Error('inner') }), 'tidying a temp file');
    expect(notes).toEqual([{ what: 'tidying a temp file', text: 'outer: inner' }]);
  });

  it('does not record a call a stop ended, as it is no failure', () => {
    const notes: unknown[] = [];
    installErrorNotes((note) => notes.push(note));
    noted(Object.assign(new Error('stopped'), { stopCut: true }), 'tidying a temp file');
    expect(notes).toEqual([]);
  });

  it('writes one line to stderr when no sink is installed', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    noted(new Error('boom'), 'tidying a temp file');
    expect(String(stderr.mock.calls[0]?.[0])).toBe('tidying a temp file: boom\n');
    stderr.mockRestore();
  });

  it('never throws when the sink does, and says so on stderr with the original text', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    installErrorNotes(() => { throw new Error('sink broke'); });
    expect(() => noted(new Error('boom'), 'tidying')).not.toThrow();
    const written = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(written).toContain('sink broke');
    expect(written).toContain('tidying: boom');
    stderr.mockRestore();
  });
});

describe('a stderr whose reader has gone away', () => {
  it('does not end the process when the closed pipe reports EPIPE after a note', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    noted(new Error('boom'), 'tidying');
    stderr.mockRestore();
    const closed = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => process.stderr.emit('error', closed)).not.toThrow();
  });
});
