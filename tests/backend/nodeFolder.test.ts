// A file another program holds for a moment is tried again before a write is reported as failed. The lock is a
// stand-in: the fs call on the held file throws what Windows answers for a file another program has open.
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { control } from '../../src/control';
import { nodeFolder } from '../../src/backend/nodeFolder';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-busy-')); dirs.push(d); return d; };
const held = (code: string, call: string) => Object.assign(new Error(`${code}: resource busy or locked, ${call}`), { code });
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

it('makes an unflushed append readable without calling fsync', () => {
  const folder = nodeFolder(tmp());
  const flush = vi.spyOn(fs, 'fsyncSync');
  folder.append('calls.jsonl', 'one\n', undefined, { flush: false });
  expect(flush).not.toHaveBeenCalled();
  expect(folder.read('calls.jsonl')).toBe('one\n');
  folder.append('calls.jsonl', 'two\n');
  expect(flush).toHaveBeenCalledTimes(1);
});

/** Make a filesystem call on a matching path throw while the test holds it. */
function lock(
  call: 'openSync' | 'renameSync' | 'writeFileSync' | 'writeSync' | 'readFileSync',
  name: string | RegExp,
  code: string,
  locked: () => boolean,
) {
  const real = (fs as any)[call].bind(fs); const count = { refused: 0, tried: 0 };
  vi.spyOn(fs, call as any).mockImplementation((...a: any[]) => {
    const on = call === 'renameSync' ? a[1] : a[0];
    const matches = typeof name === 'string' ? String(on).endsWith(name) : name.test(String(on));
    if (call === 'writeSync' || matches) {
      count.tried++;
      if (locked()) {
        count.refused++;
        throw held(code, call);
      }
    }
    return real(...a);
  });
  return count;
}

describe('a folder on disk, when a file is held by another program', () => {
  it('a read of a file held for a moment succeeds once it is let go, as an append does (#424)', () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1, 1, 1]); f.write('changes.jsonl', 'one\n'); let left = 3;
    const n = lock('readFileSync', 'changes.jsonl', 'EBUSY', () => left-- > 0);
    expect(f.read('changes.jsonl')).toBe('one\n');
    expect(n.refused).toBe(3);
  });

  it('a byte read of a file held for a moment waits the same way (#424)', () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1, 1, 1]); f.write('changes.jsonl', 'one\n'); let left = 3;
    const n = lock('readFileSync', 'changes.jsonl', 'EBUSY', () => left-- > 0);
    expect(Buffer.from(f.readBytes!('changes.jsonl')!).toString()).toBe('one\n');
    expect(n.refused).toBe(3);
  });

  it('a read of a file that stays held gives up with the busy error; an absent one reads as nothing (#424)', () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1]); f.write('changes.jsonl', 'one\n');
    const n = lock('readFileSync', 'changes.jsonl', 'EBUSY', () => true);
    expect(() => f.read('changes.jsonl')).toThrow(/EBUSY/);
    expect(n.tried).toBe(3);
    expect(f.read('absent.jsonl')).toBeNull();
  });

  it('truncate cuts a file to a size in bytes and keeps every earlier byte, invalid ones included (#756)', () => {
    const dir = tmp(); const f = nodeFolder(dir); const file = path.join(dir, 'f');
    fs.writeFileSync(file, Buffer.from([0xff, 0x0a, 0x61, 0x62, 0x63, 0x0a, 0xc3]));
    f.truncate!('f', 6);
    expect([...fs.readFileSync(file)]).toEqual([0xff, 0x0a, 0x61, 0x62, 0x63, 0x0a]);
  });

  for (const code of ['EBUSY', 'EPERM', 'EACCES']) it(`appends once the change file is let go (${code}): the line is written once`, () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1, 1, 1]); let left = 3;
    const n = lock('openSync', 'changes.jsonl', code, () => left-- > 0);
    f.append('changes.jsonl', 'one\n');
    expect(n.refused).toBe(3); expect(fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8')).toBe('one\n');
  });

  it('a change file held for 300 ms is appended to at the first save, with the waits the app ships with', () => {
    const dir = tmp(); const f = nodeFolder(dir); const until = Date.now() + 300;
    const n = lock('openSync', 'changes.jsonl', 'EBUSY', () => Date.now() < until);
    f.append('changes.jsonl', 'one\n');
    expect(n.refused).toBeGreaterThan(0); expect(fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8')).toBe('one\n');
    expect(control.timings.busyFileWaits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1000);
    expect(control.timings.busyFileWaits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1500);
  });

  it('gives up on a file that stays held, having tried once per wait and once more, and nothing is written', () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1, 1]);
    const n = lock('openSync', 'changes.jsonl', 'EBUSY', () => true);
    expect(() => f.append('changes.jsonl', 'one\n')).toThrow(/EBUSY/);
    expect(n.tried).toBe(4); expect(fs.existsSync(path.join(dir, 'changes.jsonl'))).toBe(false);
  });

  it('replaces the entire preference file once the rename is allowed', () => {
    const dir = tmp();
    const f = nodeFolder(dir, [1, 1]);
    f.write('prefs.json', '{"old":1}');
    let left = 1;
    const n = lock('renameSync', 'prefs.json', 'EPERM', () => left-- > 0);
    f.write('prefs.json', '{"new":2}');
    expect(n.refused).toBe(1);
    expect(f.read('prefs.json')).toBe('{"new":2}');
    expect(fs.readdirSync(dir)).toEqual(['prefs.json']);
  });

  it('the working copy and the rename share one wait budget', () => {
    const dir = tmp();
    const f = nodeFolder(dir, [20, 21, 22]);
    f.write('prefs.json', '{"old":1}');
    let left = 2;
    const w = lock('writeFileSync', /prefs\.json\..+\.tmp$/, 'EBUSY', () => left-- > 0);
    const r = lock('renameSync', 'prefs.json', 'EPERM', () => true);
    // count the waits themselves rather than the time they took, which a busy machine stretches (#693)
    const waited: number[] = [];
    const realWait = Atomics.wait.bind(Atomics);
    vi.spyOn(Atomics, 'wait').mockImplementation((array, index, value, ms) => {
      waited.push(Number(ms));
      return realWait(array, index, value, ms);
    });
    expect(() => f.write('prefs.json', '{"new":2}')).toThrow(/EPERM/);
    expect(w.tried).toBe(3);
    expect(r.tried).toBe(2);
    expect(waited).toEqual([20, 21, 22]);    // 2 waits for the working copy, the last 1 for the rename
  });

  it('a file written whole is forced to the disk before it replaces the old one, so a power cut leaves one or the other', () => {
    const dir = tmp();
    const f = nodeFolder(dir, [1]);
    f.write('prefs.json', '{"old":1}');
    // a disk that keeps only what was flushed: at the rename, the new text must already be on it
    const steps: string[] = []; const sync = fs.fsyncSync.bind(fs), rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => { steps.push('flush'); return sync(fd); });
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { steps.push('rename'); return rename(a, b); });
    f.write('prefs.json', '{"new":2}');
    expect(steps).toEqual(['flush', 'rename']);
    expect(f.read('prefs.json')).toBe('{"new":2}');
  });

  it('a preference file that stays held keeps its old text and removes the working copy (#213)', () => {
    const dir = tmp();
    const f = nodeFolder(dir, [1, 1]);
    f.write('prefs.json', '{"old":1}');
    lock('renameSync', 'prefs.json', 'EPERM', () => true);
    expect(() => f.write('prefs.json', '{"new":2}')).toThrow(/EPERM/);
    expect(f.read('prefs.json')).toBe('{"old":1}');
    expect(fs.readdirSync(dir)).toEqual(['prefs.json']);
  });

  it('reports the original replacement error when its working copy cannot be removed (#213)', () => {
    const dir = tmp();
    const folder = nodeFolder(dir, [1]);
    folder.write('prefs.json', '{"old":1}');
    lock('renameSync', 'prefs.json', 'EPERM', () => true);
    const remove = vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw held('EACCES', 'rmSync');
    });
    expect(() => folder.write('prefs.json', '{"new":2}')).toThrow('EPERM: resource busy or locked, renameSync');
    expect(remove).toHaveBeenCalledOnce();
    expect(folder.read('prefs.json')).toBe('{"old":1}');
    const stage = folder.list().find((name) => name.startsWith('punchlist-staging-'))!;
    const [workingCopy] = fs.readdirSync(path.join(dir, stage));
    expect(folder.read(path.join(stage, workingCopy!))).toBe('{"new":2}');
  });

  it('leaves an earlier working copy when staging its own write fails (#213)', () => {
    const dir = tmp();
    const folder = nodeFolder(dir, [1]);
    folder.write('prefs.json', '{"old":1}');
    fs.writeFileSync(path.join(dir, 'prefs.json.tmp'), 'earlier working text');
    const writeFile = fs.writeFileSync.bind(fs);
    const diskFull = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      writeFile(file, '{"new"');
      throw diskFull;
    });
    expect(() => folder.write('prefs.json', '{"new":2}')).toThrow(diskFull);
    expect(folder.read('prefs.json')).toBe('{"old":1}');
    expect(folder.read('prefs.json.tmp')).toBe('earlier working text');
    expect(folder.list().sort()).toEqual(['prefs.json', 'prefs.json.tmp']);
  });

  it('the working copy beside the preference file held (a scanner on the .tmp) is also waited for', () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1]); let left = 2;
    lock('writeFileSync', /prefs\.json\..+\.tmp$/, 'EBUSY', () => left-- > 0);
    f.write('prefs.json', '{"new":2}');
    expect(f.read('prefs.json')).toBe('{"new":2}');
  });

  it('a folder that stays refused (read-only for good) is waited for once, then tried once per write for a while', () => {
    const dir = tmp(); const f = nodeFolder(dir, [20, 20, 20]); const n = lock('openSync', 'changes.jsonl', 'EACCES', () => true);
    const at = Date.now();
    expect(() => f.append('changes.jsonl', 'one\n')).toThrow(/EACCES/);
    expect(n.tried).toBe(4);
    expect(Date.now() - at).toBeGreaterThanOrEqual(55);
    expect(() => f.append('changes.jsonl', 'two\n')).toThrow(/EACCES/);
    expect(n.tried).toBe(5);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);                            // 11 seconds on, it is waited for again
    expect(() => f.append('changes.jsonl', 'three\n')).toThrow(/EACCES/); expect(n.tried).toBe(9);
  });

  it('a folder that is gone is not waited for: it fails at once, tried once', () => {
    const dir = tmp(); const f = nodeFolder(dir); const n = lock('openSync', 'changes.jsonl', 'ENOENT', () => true);
    expect(() => f.append('changes.jsonl', 'one\n')).toThrow(/ENOENT/);
    expect(n.tried).toBe(1);
  });

  it('a write that fails after the file was opened is not made again, so no line is written twice', () => {
    const dir = tmp(); const f = nodeFolder(dir, [1, 1]); const n = lock('writeSync', '', 'EBUSY', () => true);
    expect(() => f.append('changes.jsonl', 'one\n')).toThrow(/EBUSY/); expect(n.tried).toBe(1);
  });
});

describe('a folder on disk, when the disk takes only part of a write (#126)', () => {
  /** The next write takes only the first two bytes of what it is given, and says so without an error. */
  const shortWrite = () => {
    const real = fs.writeSync.bind(fs) as (...a: any[]) => number;
    const short = (fd: number, data: string | Buffer, at?: number) => {
      const bytes = typeof data === 'string' ? Buffer.from(data) : data.subarray(at ?? 0);
      return real(fd, bytes.subarray(0, 2));
    };
    return vi.spyOn(fs, 'writeSync').mockImplementationOnce(short as any);
  };

  it('writes the rest after a short write, so the line is whole', () => {
    const dir = tmp();
    shortWrite();
    nodeFolder(dir, []).append('f', 'naïve – résumé\n');
    expect(fs.readFileSync(path.join(dir, 'f'), 'utf8')).toBe('naïve – résumé\n');
  });

  it('does not replay a partial append when a write becomes busy after open', () => {
    const dir = tmp();
    const busy = Object.assign(new Error('Write held open'), { code: 'EBUSY' });
    shortWrite().mockImplementationOnce(() => { throw busy; });
    expect(() => nodeFolder(dir, [7, 3]).append('f', 'two\n')).toThrow(busy);
    expect(fs.readFileSync(path.join(dir, 'f'), 'utf8')).toBe('tw');
  });

  it('throws when the disk takes nothing more, rather than report a short line as saved', () => {
    const dir = tmp();
    shortWrite().mockImplementationOnce((() => 0) as any);
    expect(() => nodeFolder(dir, []).append('f', 'two\n')).toThrow('ENOSPC');
    expect(fs.readFileSync(path.join(dir, 'f'), 'utf8')).toBe('tw');
  });
});

describe('journal descriptors', () => {
  const name = 'ops-install.json';

  it('rejects a directory at the journal path', () => {
    const dir = tmp();
    const file = path.join(dir, name);
    fs.mkdirSync(file);
    expect(() => nodeFolder(dir, []).readJournalBytes(name)).toThrow(file);
  });

  it('does not report an existing journal entry as missing when its open returns ENOENT', () => {
    const dir = tmp();
    const folder = nodeFolder(dir, []);
    fs.writeFileSync(path.join(dir, name), '');
    // A dangling link exists at the journal path, but opening its target reports ENOENT.
    lock('openSync', name, 'ENOENT', () => true);
    const read = () => folder.readJournalBytes(name);
    expect(read).toThrow(path.join(dir, name));
    expect(read).toThrow(expect.objectContaining({ cause: expect.objectContaining({ code: 'ENOENT' }) }));
    expect(folder.readJournalBytes('absent.json')).toEqual({ kind: 'missing' });
  });

  it.each(['read', 'sync', 'append'] as const)('rejects a zero-size non-file on journal %s', (operation) => {
    const dir = tmp();
    const folder = nodeFolder(dir, []);
    const file = path.join(dir, name);
    fs.writeFileSync(file, '');
    const read = folder.readJournalBytes(name);
    if (read.kind !== 'whole') throw new Error('Expected a regular empty journal');
    // Model Windows opening a directory and reporting a zero size instead of refusing the open.
    const stat = fs.statSync(file, { bigint: true });
    vi.spyOn(fs, 'fstatSync').mockReturnValue(Object.assign(stat, { isFile: () => false }));
    const run = {
      read: () => folder.readJournalBytes(name),
      sync: () => folder.syncJournalFile(name, read.cursor),
      append: () => folder.append(name, 'frame'),
    }[operation];
    expect(run).toThrow(`Not a regular file: ${file}`);
    expect(fs.readFileSync(file)).toHaveLength(0);
  });
});

it('copies a staged file without reading it whole when links are unavailable and preserves an occupied name', () => {
  const dir = tmp();
  const source = path.join(tmp(), 'staged.bin');
  const bytes = Buffer.alloc(320 * 1024, 71);
  fs.writeFileSync(source, bytes);
  vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw held('EXDEV', 'link'); });
  const readWhole = vi.spyOn(fs, 'readFileSync');
  const folder = nodeFolder(dir);
  folder.publishExclusiveFile('pack.bin', source);
  expect(readWhole).not.toHaveBeenCalledWith(source);
  expect(fs.readFileSync(path.join(dir, 'pack.bin'))).toEqual(bytes);
  fs.writeFileSync(source, 'different');
  expect(() => folder.publishExclusiveFile('pack.bin', source)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
  expect(fs.readFileSync(path.join(dir, 'pack.bin'))).toEqual(bytes);
});
