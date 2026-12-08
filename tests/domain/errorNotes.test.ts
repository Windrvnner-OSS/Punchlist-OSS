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

  it('a sink that itself notes an error does not loop, and the inner note goes to stderr', () => {
    const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let calls = 0;
    installErrorNotes(() => { calls++; noted(new Error('inner'), 'the sink'); });
    noted(new Error('outer'), 'first');
    expect(calls).toBe(1);
    expect(written.mock.calls.join('')).toContain('the sink: inner');
    written.mockRestore();
  });
});
