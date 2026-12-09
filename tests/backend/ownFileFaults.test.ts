// @vitest-environment node
// A PC's own log files (documents, checks, conversations) stay whole and healed through torn writes (#784, #756, #749).
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { appendOwn, healOwn } from '../../src/backend/ownFile';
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
    expect(shared.read('f')!.split('\n')).toEqual(['one', 'tw', 'two', 'three', '']);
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
});
