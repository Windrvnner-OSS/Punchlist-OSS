// A deliberately ignored error is still recorded, with the whole chain of what it said.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installErrorNotes, noted, notedUnless, type ErrorNote } from '../../src/ports/errorNotes';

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

  it('records an error whose own text cannot be read, without throwing', () => {
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    const hostile = { get cause(): never { throw new Error('getter broke'); } };
    expect(() => noted(hostile, 'reading something')).not.toThrow();
    expect(notes).toHaveLength(1);
  });

  it('keeps the provider and the model id of an error tagged with them', () => {
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    noted(Object.assign(new Error('rate limit'), { provider: 'A provider', model: 'model-9' }), 'a call');
    expect(notes[0].text).toBe('A provider (model-9): rate limit');
  });

  it('notedUnless stays quiet for the usual kind and notes any other', () => {
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    notedUnless(Object.assign(new Error('gone'), { code: 'ENOENT' }), 'a probe', 'ENOENT');
    notedUnless(Object.assign(new Error('denied'), { code: 'EACCES' }), 'a probe', 'ENOENT');
    expect(notes.map((note) => note.text)).toEqual(['denied']);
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
