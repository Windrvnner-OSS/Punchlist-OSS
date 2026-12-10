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

  it('a shared refusal never attempts the local append', () => {
    const shared = new Refusing();
    const local = new Tearing();
    shared.refuse = true;
    local.tear = 1;
    expect(() => appendOwn(shared, local, 'f', 'one\n')).toThrow('ENOSPC');
    expect(local.read('f')).toBeNull();
    expect(local.tear).toBe(1);
    shared.refuse = false;
    healOwn(shared, local, 'f');
    expect(shared.read('f')).toBeNull();
  });

  it('a shared commit survives local failure and a restart before local backfill', () => {
    const shared = new Mem();
    const local = new Tearing();
    local.tear = 0;
    expect(() => appendOwn(shared, local, 'f', 'one\n')).not.toThrow();
    expect(shared.read('f')).toBe('one\n');
    const restarted = new Mem();
    healOwn(shared, restarted, 'f');
    healOwn(shared, restarted, 'f');
    expect(restarted.read('f')).toBe('one\n');
  });

  it('the next shared-first append marks the previous fragment and accepts a write that landed', () => {
    const shared = new Tearing();
    const local = new Mem();
    shared.tear = 2;
    expect(() => appendOwn(shared, local, 'f', 'one\n')).toThrow('ENOSPC');
    expect(local.read('f')).toBeNull();
    healOwn(shared, local, 'f');
    shared.tear = 4;
    expect(() => appendOwn(shared, local, 'f', 'two\n')).not.toThrow();
    expect(shared.read('f')).toBe('on (incomplete append)\ntwo\n');
    healOwn(shared, local, 'f', { whole: true });
    expect(local.read('f')).toBe('two\n');
  });

  it('a shared refusal without a local folder still throws even if the line landed', () => {
    const shared = new Tearing();
    shared.tear = 4;
    expect(() => appendOwn(shared, undefined, 'f', 'one\n')).toThrow('ENOSPC');
    expect(shared.read('f')).toBe('one\n');
  });

  it('keeps the plain append contract for a shared-only sink', () => {
    const shared = new Mem();
    const read = shared.read.bind(shared);
    shared.read = () => { throw new Error('shared sink cannot read'); };
    expect(() => appendOwn(shared, undefined, 'f', 'one\n')).not.toThrow();
    expect(read('f')).toBe('one\n');
  });

  it('a local append that throws after landing is committed and shared', () => {
    const shared = new Mem();
    const local = new Tearing();
    local.tear = 4;
    expect(appendOwn(shared, local, 'f', 'one\n', 'local-first')).toBeUndefined();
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

  it('a torn local end that cannot be read is not glued to by an append', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\ntw');
    const read = local.read.bind(local);
    local.read = (n: string) => { if (n === 'f') throw new Error('EBUSY'); return read(n); };
    expect(() => appendOwn(shared, local, 'f', 'three\n', 'local-first')).toThrow('reading the end of f');
    local.read = read;
    expect(local.read('f')).toBe('one\ntw');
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

  it('a shared-first append marks a part line left by the previous append before adding its own', () => {
    const shared = new Tearing(); const local = new Mem();
    appendOwn(shared, local, 'f', 'one\n');
    shared.tear = 2;
    expect(() => appendOwn(shared, local, 'f', 'two\n')).toThrow('ENOSPC');
    appendOwn(shared, local, 'f', 'three\n');
    expect(shared.read('f')).toBe('one\ntw (incomplete append)\nthree\n');
  });

  it('a shared-first append whose shared end cannot be read throws and writes nothing', () => {
    const shared = new Mem(); const local = new Mem();
    local.write('f', 'one\n');                                // a file from an earlier run: its end is looked at first
    shared.write('f', 'one\n');
    shared.read = () => { throw new Error('EBUSY'); };
    expect(() => appendOwn(shared, local, 'f', 'two\n')).toThrow('EBUSY');
    expect(local.read('f')).toBe('one\n');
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

  it('a read-time heal whose restore tears does not let the next shared-first append glue to the part line', () => {
    const shared = new Tearing(); const local = new Mem();
    appendOwn(shared, local, 'f', '{"n":1}\n');
    shared.write('f', '');                                  // the sync client lost the shared lines
    shared.tear = 3;
    healOwn(shared, local, 'f');                            // the restore tears: error noted
    appendOwn(shared, local, 'f', '{"n":2}\n');
    expect(shared.read('f')!.split('\n')).toContain('{"n":2}');
  });

  it('a local copy replaced by an empty file after a warm hint is filled again from the shared copy', () => {
    const local = new Mem();
    let time = 7;
    const shared = Object.assign(new Mem(), { modifiedAt: () => time });
    Object.assign(local, { modifiedAt: () => time });
    appendOwn(shared, local, 'f', 'one\n');
    healOwn(shared, local, 'f');
    local.write('f', '');                                   // a restore or a sync replaced the local file
    time += 1;
    healOwn(shared, local, 'f');
    expect(local.read('f')).toBe('one\n');
  });

  it('an append that finds a file changed by something else is compared whole next time, not trusted', () => {
    const local = new Mem();
    const shared = Object.assign(new Mem(), { modifiedAt: () => 7 });
    appendOwn(shared, local, 'f', 'one\n');
    healOwn(shared, local, 'f');
    const append = shared.append.bind(shared);
    shared.append = (n, t) => { append(n, t); shared.files.set(n, `${shared.files.get(n)}extra\n`); };
    appendOwn(shared, local, 'f', 'two\n');
    const read = vi.spyOn(shared, 'read');
    healOwn(shared, local, 'f');
    expect(read).toHaveBeenCalled();
  });

  it('#756: after a failed append on a file holding an invalid byte, the next append cuts only the fragment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'own-756-'));
    try {
      const real = nodeFolder(dir);
      const file = path.join(dir, 'f');
      fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff]), Buffer.from('bad\ngood line\n')]));
      let tear = true;
      const local = {
        ...real,
        append(name: string, text: string) {
          if (tear) {
            tear = false;
            real.append(name, text.slice(0, 3));
            throw new Error('ENOSPC');
          }
          real.append(name, text);
        },
      };
      const shared = new Mem();
      expect(() => appendOwn(shared, local, 'f', 'next\n', 'local-first')).toThrow('ENOSPC');
      appendOwn(shared, local, 'f', 'later\n', 'local-first');
      expect(fs.readFileSync(file).toString('latin1')).toBe('\xffbad\ngood line\nlater\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
