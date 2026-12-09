// @vitest-environment node
// A PC's own log files (documents, checks, conversations) stay whole and healed through torn writes (#784, #756, #749).
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { appendOwn, healOwn, holdsFailedAppend } from '../../src/backend/ownFile';
import { Mem, Tearing } from './reviewKit';

class Refusing extends Mem {
  refuse = false;
  private full() { return Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); }
  append(n: string, t: string) {
    if (this.refuse) throw this.full();
    super.append(n, t);
  }
  write(n: string, t: string) {
    if (this.refuse) throw this.full();
    super.write(n, t);
  }
}

afterEach(() => { vi.useRealTimers(); });

describe('own log faults', () => {
  it('#784: a same-size shared copy with a line missing is repaired by an ordinary heal', () => {
    const shared = new Mem(); const local = new Mem();
    const lines = Array.from({ length: 2000 }, (_, i) => `line-${String(i).padStart(5, '0')}`);
    local.write('f', `${lines.join('\n')}\n`);
    const torn = [...lines]; torn[1000] = 'XXXX-01000';
    shared.write('f', `${torn.join('\n')}\n`);
    expect(shared.size('f')).toBe(local.size('f'));
    healOwn(shared, local, 'f');
    expect((shared.read('f') ?? '').split('\n')).toContain('line-01000');
  });

  it('#749: lines of a failed local append whose take-back also fails are not shared after a restart', () => {
    const shared = new Mem(); const files = new Map<string, string>();
    // the log file is held (its cut-back is refused) while the note beside it can still be written
    const local = new Tearing(); local.files = files;
    const rewrite = local.write.bind(local);
    local.write = (n: string, t: string) => { if (n === 'f') throw new Error('EBUSY'); rewrite(n, t); };
    appendOwn(shared, local, 'f', 'one\n');
    local.tear = 6;
    expect(() => appendOwn(shared, local, 'f', 'two\nthree\n')).toThrow('ENOSPC');
    const restarted = new Tearing(); restarted.files = files;
    shared.write('f', 'one\n');
    healOwn(shared, restarted, 'f', { whole: true });
    expect(shared.read('f')).toBe('one\n');
    expect(restarted.read('f')).toBe('one\n');
  });

  it('#749: a line whose shared append failed and whose local take-back failed is not shared by the next heal', () => {
    const shared = new Refusing(); const local = new Refusing();
    appendOwn(shared, local, 'g', 'one\n');
    shared.refuse = true;
    const write = local.write.bind(local);
    local.write = () => { throw new Error('ENOSPC'); };
    expect(() => appendOwn(shared, local, 'g', 'two\n')).toThrow();
    local.write = write; shared.refuse = false;
    healOwn(shared, local, 'g');
    expect(shared.read('g')).toBe('one\n');
  });

  it('#749: a note that outlived its failure never cuts lines appended after it', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\nthree\n');                              // 'two' failed and was cut; then 'three' was kept
    local.write('f.failed', JSON.stringify({ size: 4, text: 'two\n' }));   // the note could not be removed
    healOwn(shared, local, 'f', { whole: true });
    expect(local.read('f')).toBe('one\nthree\n');
    expect(shared.read('f')).toBe('one\nthree\n');
  });

  it('#749: a note whose size matches the start of the failed text cuts only that', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntw');
    local.write('f.failed', JSON.stringify({ size: 4, text: 'two\nthree\n' }));
    healOwn(shared, local, 'f', { whole: true });
    expect(local.read('f')).toBe('one\n');
    expect(shared.read('f')).toBe('one\n');
  });

  it('a torn end of the shared copy is ended before the first repaired line, so no line is glued to it', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntwo\nthree\n');
    shared.write('f', 'one\ntw');
    healOwn(shared, local, 'f');
    expect(shared.read('f')!.split('\n')).toEqual(['one', 'tw (incomplete append)', 'two', 'three', '']);
  });

  it('a torn end that parses as a record is marked, never promoted to a record (plan: quarantine)', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'a\nb\n');
    shared.write('f', 'a\n{"x":2}');
    healOwn(shared, local, 'f');
    const lines = shared.read('f')!.split('\n');
    expect(lines).not.toContain('{"x":2}');
    expect(lines).toContain('b');
  });

  it('#749: a failure note that cannot be removed stops the next append, so a retry of the same text survives', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntwo\n');
    local.write('f.failed', JSON.stringify({ size: 4, text: 'two\n' }));
    const write = local.write.bind(local);
    local.write = (n: string, t: string) => { if (n === 'f.failed') throw new Error('EBUSY'); write(n, t); };
    expect(() => appendOwn(shared, local, 'f', 'two\n')).toThrow();
    expect(local.read('f')).toBe('one\n');
  });

  it('#749: a note that cannot be read leaves the file unhealed rather than sharing a failed line', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntwo\n');
    local.write('f.failed', JSON.stringify({ size: 4, text: 'two\n' }));
    const read = local.read.bind(local);
    local.read = (n: string) => { if (n === 'f.failed') throw new Error('EBUSY'); return read(n); };
    healOwn(shared, local, 'f', { whole: true });
    expect(shared.read('f') ?? '').not.toContain('two');
  });

  it('a torn local end that cannot be read is not glued to by an append', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntw');
    const read = local.read.bind(local);
    local.read = (n: string) => { if (n === 'f') throw new Error('EBUSY'); return read(n); };
    expect(() => appendOwn(shared, local, 'f', 'three\n')).toThrow('reading the end of f');
    local.read = read;
    expect(local.read('f')).toBe('one\ntw');
  });

  it('#749: a failed shared append whose local take-back cannot read the file is still not shared later', () => {
    const shared = new Refusing(); const local = new Mem();
    appendOwn(shared, local, 'g', 'one\n');
    shared.refuse = true;
    const read = local.read.bind(local);
    local.read = () => { throw new Error('EBUSY'); };
    expect(() => appendOwn(shared, local, 'g', 'two\n')).toThrow();
    local.read = read; shared.refuse = false;
    healOwn(shared, local, 'g');
    expect(shared.read('g')).toBe('one\n');
  });

  it('#749: a note whose stat fails (reads as absent) is still found, so a retry of its text survives a restart', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\n');
    local.write('f.failed', JSON.stringify({ size: 4, text: 'two\n' }));
    const size = local.size.bind(local);
    local.size = (n: string) => (n === 'f.failed' ? -1 : size(n));
    appendOwn(shared, local, 'f', 'two\n');
    const restarted = new Mem(); restarted.files = local.files;
    healOwn(shared, restarted, 'f', { whole: true });
    expect(restarted.read('f')).toBe('one\ntwo\n');
  });

  it('a shared line with no line end that the local copy holds is quarantined and restored in one heal', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntwo\n');
    shared.write('f', 'one\ntwo');
    healOwn(shared, local, 'f');
    const lines = shared.read('f')!.split('\n');
    expect(lines).toContain('two (incomplete append)');
    expect(lines).toContain('two');
  });

  it('an unreadable note counts as a failed append that is held, so conversation numbers are kept', () => {
    const local = new Mem();
    local.write('f.failed', '{}');
    local.read = () => { throw new Error('EBUSY'); };
    expect(holdsFailedAppend(local, 'f')).toBe(true);
  });

  it('a clock moved backward does not extend the hint', () => {
    vi.useFakeTimers();
    const local = new Mem();
    const shared = Object.assign(new Mem(), { modifiedAt: () => 7 });
    local.write('f', 'one\ntwo\n');
    shared.write('f', 'one\ntwo\n');
    healOwn(shared, local, 'f');
    shared.write('f', 'one\nXXX\n');
    vi.setSystemTime(Date.now() - 100_000);
    vi.advanceTimersByTime(61_000);
    healOwn(shared, local, 'f');
    expect(shared.read('f')!.split('\n')).toContain('two');
  });

  it('own appends do not renew the hint: a same-size bad copy is found a minute after the last compare', () => {
    vi.useFakeTimers();
    const local = new Mem();
    const shared = Object.assign(new Mem(), { modifiedAt: () => 7 });
    appendOwn(shared, local, 'f', 'one\n');
    healOwn(shared, local, 'f');                                           // compared whole
    shared.write('f', 'bad\n');
    vi.advanceTimersByTime(30_000);
    appendOwn(shared, local, 'f', 'two\n');
    vi.advanceTimersByTime(31_000);
    shared.write('f', 'bad\nbad\nbad\n'.slice(0, local.size('f')));
    healOwn(shared, local, 'f');
    expect(shared.read('f')!.split('\n')).toContain('one');
  });

  it('a file compared a moment ago is not read again, and is compared again once the hint has expired (#784)', () => {
    vi.useFakeTimers();
    const local = new Mem();
    const shared = Object.assign(new Mem(), { modifiedAt: () => 7 });          // a replacement that kept its time
    local.write('f', 'one\ntwo\n');
    shared.write('f', 'one\ntwo\n');
    const read = vi.spyOn(shared, 'read');
    healOwn(shared, local, 'f');
    healOwn(shared, local, 'f');
    expect(read).toHaveBeenCalledTimes(1);
    shared.write('f', 'one\nXXX\n');
    vi.advanceTimersByTime(61_000);
    healOwn(shared, local, 'f');
    expect(shared.read('f')!.split('\n')).toContain('two');
  });

  it('#756: after a failed append on a file holding an invalid byte, the take-back keeps every earlier byte', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-756-'));
    const real = nodeFolder(dir);
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff]), Buffer.from('bad\ngood line\n')]));
    let tear = true;
    const local = { ...real, append: (n: string, t: string) => {
      if (tear) { tear = false; real.append(n, t.slice(0, 3)); throw new Error('ENOSPC'); }
      real.append(n, t);
    } };
    expect(() => appendOwn(new Mem(), local, 'f', 'next\n')).toThrow('ENOSPC');
    appendOwn(new Mem(), local, 'f', 'later\n');
    expect(fs.readFileSync(file).toString('latin1')).toBe('\xffbad\ngood line\nlater\n');
  });
});

describe('change files', () => {
  it('#784: a same-size shared change file with a line missing is repaired by an ordinary heal', async () => {
    const { LocalChanges } = await import('../../src/backend/localChanges');
    const local = new Mem(); const shared = new Mem();
    const line = (n: number) => JSON.stringify({ v: 1, pc: 'pc1', seq: n });
    const name = 'changes-pc1-d1.jsonl';
    local.write(name, `${line(10)}\n${line(11)}\n${line(12)}\n`);
    shared.write(name, `${line(10)}\n${line(21)}\n${line(12)}\n`);
    expect(shared.size(name)).toBe(local.size(name));
    new LocalChanges(local, 'pc1').heal(shared, name);
    expect((shared.read(name) ?? '').split('\n')).toContain(line(11));
  });

  it('a torn change line that parses is marked on a whole heal, never made a record', async () => {
    const { LocalChanges } = await import('../../src/backend/localChanges');
    const local = new Mem(); const shared = new Mem();
    const line = (n: number) => JSON.stringify({ v: 1, pc: 'pc1', seq: n });
    const name = 'changes-pc1-d1.jsonl';
    local.write(name, `${line(10)}\n${line(11)}\n`);
    shared.write(name, `${line(10)}\n${line(12)}`);
    new LocalChanges(local, 'pc1').heal(shared, name, true);
    const lines = (shared.read(name) ?? '').split('\n');
    expect(lines).not.toContain(line(12));
    expect(lines).toContain(line(11));
  });

  it('a torn shared change file is ended before a repaired line even when healed whole', async () => {
    const { LocalChanges } = await import('../../src/backend/localChanges');
    const local = new Mem(); const shared = new Mem();
    const line = (n: number) => JSON.stringify({ v: 1, pc: 'pc1', seq: n });
    const name = 'changes-pc1-d1.jsonl';
    local.write(name, `${line(10)}\n${line(11)}\n`);
    shared.write(name, `${line(10)}\n{"pc":`);
    new LocalChanges(local, 'pc1').heal(shared, name, true);
    expect((shared.read(name) ?? '').split('\n')).toContain(line(11));
  });
});
