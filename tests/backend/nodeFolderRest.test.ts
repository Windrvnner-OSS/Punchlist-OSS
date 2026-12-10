// After a file stayed refused for the whole wait, only that file is tried once per write for a while.
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-r2-')); dirs.push(d); return d; };
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('a folder after one file stayed refused', () => {
  it('a journal held past the full wait (a scanner) does not stop a change file busy for 30 ms from being waited for', () => {
    const dir = tmp(); const f = nodeFolder(dir, [20, 20, 20]);
    const real = fs.renameSync.bind(fs);
    // Every try of the first write is refused: three waits, four tries
    let journalRefusals = 4;
    const realOpen = fs.openSync.bind(fs); let cUntil = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation(((a: any, b: any) => {
      if (!String(b).endsWith('ops.json') || journalRefusals-- <= 0) return real(a, b);
      // A loaded machine can stall the process longer than the waits; the hold counts tries, not the clock
      for (const stalled = Date.now() + 80; Date.now() < stalled;) { /* wait */ }
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }) as any);
    vi.spyOn(fs, 'openSync').mockImplementation(((p: any, ...r: any[]) => { if (String(p).endsWith('changes.jsonl') && Date.now() < cUntil) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return (realOpen as any)(p, ...r); }) as any);
    // Refused on every try, however long the tries took
    expect(() => f.write('ops.json', '{}')).toThrow(/EBUSY/);
    cUntil = Date.now() + 30;                                           // a sync client holds the change file for 30 ms
    let err: unknown = null; try { f.append('changes.jsonl', 'line\n'); } catch (e) { err = e; }
    expect(err).toBeNull();
  });
  it('two folders keep their own waits', () => {
    const dirA = tmp();
    const dirB = tmp();
    const a = nodeFolder(dirA, [5]);
    const b = nodeFolder(dirB, [5]);
    const pathA = path.join(dirA, 'x.jsonl');
    const pathB = path.join(dirB, 'x.jsonl');
    const attempts = new Map<string, number>();
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const name = String(file);
      if (name === pathA || name === pathB) {
        const attempt = (attempts.get(name) ?? 0) + 1;
        attempts.set(name, attempt);
        if (name === pathA || attempt === 1) throw Object.assign(new Error(`Busy: ${name}`), { code: 'EBUSY' });
      }
      return open(file, flags, mode);
    });
    expect(() => a.append('x.jsonl', 'Office change\n')).toThrow(expect.objectContaining({ code: 'EBUSY' }));
    b.append('x.jsonl', 'Laptop change\n');
    expect(attempts).toEqual(new Map([[pathA, 2], [pathB, 2]]));
    expect(fs.existsSync(pathA)).toBe(false);
    expect(fs.readFileSync(pathB, 'utf8')).toBe('Laptop change\n');
  });
});
