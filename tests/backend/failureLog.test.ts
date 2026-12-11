// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterEach, describe, expect, it, vi } from 'vitest';

const cap = vi.hoisted(() => ({ bytes: 20_000 }));
vi.mock('../../src/control', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/control')>();
  const debug = { ...real.control.debug, get failureLogBytes() { return cap.bytes; } };
  return { ...real, control: { ...real.control, debug } };
});
import { failureLog } from '../../src/backend/failureLog';
import { writeFailureLine } from '../../src/backend/failureLine';
import * as errorNotes from '../../src/ports/errorNotes';
import { memoryFolder } from '../adapters/memoryFolder';

const entry = (n: number, cause = `HTTP 429 number ${n}`) => (
  { at: '2026-12-05T10:00:00Z', what: 'draft', id: `q_${n}`, cause }
);
const total = (folder: ReturnType<typeof memoryFolder>) =>
  [...folder.files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);

afterEach(() => { cap.bytes = 20_000; });

describe('the failure log in its own numbered files', () => {
  it('keeps what a failure said, newest last, in failures.1.jsonl', () => {
    const folder = memoryFolder();
    const log = failureLog(folder as never);
    log.record(entry(1));
    log.record(entry(2));
    expect(log.read()).toEqual([entry(1), entry(2)]);
    expect([...folder.files.keys()]).toEqual(['failures.1.jsonl']);
  });

  it.each(['EACCES', 'EBUSY'])('notes the original %s rotation error and still records the failure', (code) => {
    cap.bytes = 1_000;
    const folder = memoryFolder();
    const log = failureLog(folder as never);
    const first = entry(1, 'a'.repeat(500));
    const second = entry(2);
    log.record(first);
    const message = `${code}: rotation create failed`;
    const denied = Object.assign(new Error(message), { code });
    vi.spyOn(folder, 'createExclusive').mockImplementationOnce(() => { throw denied; });
    const noted = vi.spyOn(errorNotes, 'noted');
    const sink = vi.fn();
    errorNotes.installErrorNotes(sink);
    try {
      expect(log.record(second)).toMatchObject({ ok: true });
      expect(noted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code, message }), 'rotating the log');
      expect(sink).toHaveBeenCalledExactlyOnceWith({ what: 'rotating the log', text: message });
      expect(log.read()).toEqual([first, second]);
      expect([...folder.files.keys()]).toEqual(['failures.1.jsonl']);
    } finally {
      noted.mockRestore();
      errorNotes.installErrorNotes(undefined);
    }
  });

  it('keeps every file within the cap over 3,000 failures and keeps the newest in order', () => {
    cap.bytes = 200_000;
    const folder = memoryFolder();
    const log = failureLog(folder as never);
    const cause = '失敗 café 😀 '.repeat(20);
    for (let n = 0; n < 3_000; n++) log.record(entry(n, cause));
    const kept = log.read();
    expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
    expect(kept.length).toBeGreaterThan(300);
    expect(kept.length).toBeLessThan(3_000);
    expect(kept.map((line) => line.id)).toEqual(
      Array.from({ length: kept.length }, (_, i) => `q_${3_000 - kept.length + i}`));
  });

  it('cuts one failure longer than the whole cap at a code-point boundary, quotes and newlines escaped', () => {
    cap.bytes = 1_000;
    const folder = memoryFolder();
    const log = failureLog(folder as never);
    log.record(entry(1));
    const result = log.record(entry(2, `HTTP 500: ${'"bad"\n😀'.repeat(4_000)}`));
    expectOk(result);
    const kept = log.read();
    expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
    expect(kept.at(-1)?.cause.startsWith('HTTP 500: "bad"\n😀')).toBe(true);
    expect(kept.at(-1)?.cause).not.toContain('�');
  });

  it('fails, keeping the older failures, when a line cannot fit even without its cause', () => {
    cap.bytes = 1_000;
    const log = failureLog(memoryFolder() as never);
    log.record(entry(1));
    expect(log.record({ ...entry(2), id: '界'.repeat(400) }).ok).toBe(false);
    expect(log.read()).toEqual([entry(1)]);
  });

  it('reports a damaged line as it is rather than dropping it', () => {
    const folder = memoryFolder();
    folder.files.set('failures.1.jsonl', '{"at":\n');
    const log = failureLog(folder as never);
    log.record(entry(1));
    expect(log.read()).toEqual([
      { at: '', what: 'damaged failure log line', id: 'failures.1.jsonl:1', cause: '{"at":' },
      entry(1),
    ]);
  });

  it('numbers a damaged line by its place in its file, counting the blank framing lines', () => {
    const folder = memoryFolder();
    folder.files.set('failures.1.jsonl', `\n${JSON.stringify(entry(1))}\n\nnot json\n`);
    expect(failureLog(folder as never).read()[1]).toMatchObject({ id: 'failures.1.jsonl:4', cause: 'not json' });
  });

  it('lists the readable files and names the one that cannot be read', () => {
    const folder = memoryFolder();
    folder.files.set('failures.1.jsonl', `\n${JSON.stringify(entry(1))}\n`);
    folder.files.set('failures.2.jsonl', `\n${JSON.stringify(entry(2))}\n`);
    const read = folder.read;
    folder.read = (name: string) => {
      if (name === 'failures.1.jsonl') throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return read(name);
    };
    expect(failureLog(folder as never).read()).toEqual([
      { at: '', what: 'unreadable failure log file', id: 'failures.1.jsonl', cause: 'EBUSY: resource busy' },
      entry(2),
    ]);
  });

  it('names a listed file that is gone every time it is read, rather than leaving it out', () => {
    const folder = memoryFolder();
    folder.files.set('failures.1.jsonl', '');
    folder.read = () => null;
    expect(failureLog(folder as never).read()).toEqual([
      {
        at: '', what: 'unreadable failure log file', id: 'failures.1.jsonl',
        cause: 'The file was gone when it was read',
      },
    ]);
  });

  it('reports a write the folder refuses', () => {
    const folder = memoryFolder();
    folder.append = () => {
      throw new Error('The disk is full', { cause: new Error('ENOSPC: no space left on device') });
    };
    const result = failureLog(folder as never).record(entry(1));
    expect(result).toMatchObject({
      ok: false,
      error: { message: 'Could not append the failure log: The disk is full: ENOSPC: no space left on device' },
    });
  });
});

it('keeps the whole cause of a log file that cannot be read', () => {
  const folder = {
    list: () => ['failures.1.jsonl'], size: () => 10, append: () => {}, write: () => {}, remove: () => {},
    createExclusive: () => true,
    read: () => { throw new Error('read failed', { cause: new Error('disk I/O error') }); },
  };
  const lines = failureLog(folder as never).read();
  expect(JSON.stringify(lines)).toContain('read failed: disk I/O error');
});

it('keeps the reply of a rejected reply beside its cause', () => {
  const log = failureLog(memoryFolder() as never);
  log.record({ ...entry(1, 'The reply could not be used.'), reply: 'short reply' });
  expect(log.read()).toEqual([{ ...entry(1, 'The reply could not be used.'), reply: 'short reply' }]);
});

it('trims the reply before the cause when one line cannot fit', () => {
  cap.bytes = 2_000;
  const folder = memoryFolder();
  const log = failureLog(folder as never);
  log.record({ ...entry(2, 'The reply could not be used.'), reply: `{"text":"${'é'.repeat(5_000)}"}` });
  const [line] = log.read();
  expect(line.cause).toBe('The reply could not be used.');
  expect(line.reply?.startsWith('{"text":"é')).toBe(true);
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
});

it('trims the cause too when even the bare line leaves no room for the reply', () => {
  cap.bytes = 300;
  const folder = memoryFolder();
  const log = failureLog(folder as never);
  log.record({ ...entry(3, `HTTP 500: ${'x'.repeat(2_000)}`), reply: 'kept only if it fits' });
  const [line] = log.read();
  expect(line.cause.startsWith('HTTP 500: x')).toBe(true);
  expect(total(folder)).toBeLessThanOrEqual(cap.bytes);
});

it.each([
  { diagnostic: undefined, expected: 'EIO: source read failed' },
  { diagnostic: 'Provider (model): reply rejected', expected: 'Provider (model): reply rejected' },
])('reports only the chosen diagnostic when a failure line cannot be written ($diagnostic)', ({
  diagnostic, expected,
}) => {
  const folder = memoryFolder();
  cap.bytes = 1;
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const line = { ...entry(1, 'EIO: source read failed'), reply: 'private reply' };
    writeFailureLine(failureLog(folder), line, diagnostic);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      'failure log not written (The failure details do not fit in the log):', 'draft', 'q_1', expected,
    );
  } finally {
    stderr.mockRestore();
  }
});

it('counts blanks and preserves damage across files with hundreds of records', () => {
  const folder = memoryFolder();
  const records = Array.from({ length: 400 }, (_, index) => entry(index));
  const encoded = records.map((record) => JSON.stringify(record)).join('\n');
  folder.files.set('failures.1.jsonl', `\n${encoded}\n\n bad JSON \n{"at":`);
  folder.files.set('failures.2.jsonl', `\n \n${JSON.stringify(entry(400))}\n`);
  const damaged = (id: string, cause: string) => ({ at: '', what: 'damaged failure log line', id, cause });
  expect(failureLog(folder as never).read()).toEqual([
    ...records,
    damaged('failures.1.jsonl:403', ' bad JSON '),
    damaged('failures.1.jsonl:404', '{"at":'),
    damaged('failures.2.jsonl:2', ' '),
    entry(400),
  ]);
});
