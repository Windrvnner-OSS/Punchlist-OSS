// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { Mem } from './reviewKit';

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
