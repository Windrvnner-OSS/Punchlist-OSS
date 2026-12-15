// @vitest-environment node
// #2451: A save looks for another program holding the workbook itself, as a second Excel is refused: it opens the
// workbook for writing and closes it at once. Only a sharing violation (EBUSY) is "in use"; reads never look.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editLocks } from '../../src/backend/qaLogEditLock';
import { sha256 } from '../../src/backend/qaLogFolder';
import { inUseByAnotherProgram } from '../../src/backend/qaLogInUse';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { content, STEPS, stubConverter } from './qaLogStubConverter';

let root: string;
let folder: string;
let was: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'in-use-'));
  folder = path.join(root, 'share');
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(root, 'tmp'));
  was = process.env.TMPDIR;
  process.env.TMPDIR = path.join(root, 'tmp');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (was === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = was;
  fs.rmSync(root, { recursive: true, force: true });
});

const live = (file: string) => path.join(folder, file);
const failure = (code: string) => Object.assign(new Error(`${code}: refused by the stub`), { code });

/** Every open of `workbook` for writing in place, as `flags`; with `code`, such an open fails with that code. */
function writeOpensOf(workbook: string, code?: string) {
  const realOpen = fs.openSync;
  const seen: unknown[] = [];
  vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(target) === workbook && flags === 'r+') {
      seen.push(flags);
      if (code) throw failure(code);
    }
    return realOpen(target, flags, mode);
  }) as typeof fs.openSync);
  return seen;
}

function logIn(file: string) {
  fs.writeFileSync(live(file), content(file));
  return { folder, file, sheet: 'Log', steps: STEPS, stamp: sha256(fs.readFileSync(live(file))) };
}

const service = () => nodeQaLogs({
  convert: stubConverter().convert,
  locks: editLocks({ user: 'me', host: 'pc1', profile: 'file:///profile-a' }),
  now: () => new Date(2026, 0, 5, 9, 7),
});

describe('the probe', () => {
  it('finds a free workbook free, and writes nothing to it', () => {
    fs.writeFileSync(live('Log.xlsx'), 'original workbook');
    const before = fs.statSync(live('Log.xlsx'));
    expect(inUseByAnotherProgram(live('Log.xlsx'))).toBe(false);
    expect(fs.readFileSync(live('Log.xlsx'), 'utf8')).toBe('original workbook');
    expect(fs.statSync(live('Log.xlsx')).mtimeMs).toBe(before.mtimeMs);
  });

  it('counts a sharing violation (EBUSY) as in use by another program', () => {
    fs.writeFileSync(live('Log.xlsx'), 'original workbook');
    writeOpensOf(live('Log.xlsx'), 'EBUSY');
    expect(inUseByAnotherProgram(live('Log.xlsx'))).toBe(true);
  });

  it.each(['EPERM', 'EACCES', 'ENOENT'])('does not count %s as in use', (code) => {
    fs.writeFileSync(live('Log.xlsx'), 'original workbook');
    writeOpensOf(live('Log.xlsx'), code);
    expect(inUseByAnotherProgram(live('Log.xlsx'))).toBe(false);
  });

  it('finds a missing workbook free', () => {
    expect(inUseByAnotherProgram(live('Gone.xlsx'))).toBe(false);
  });
});

describe('a save while another program holds the workbook', () => {
  // An .xlsx or .xlsm is written in place; an .xls waits while it is open, as it may still be saved by its owner.
  it.each(['Log.xlsx', 'Log.xlsm', 'Log.xls'])('stops %s as busy, unnamed, and changes nothing', async (file) => {
    const request = logIn(file);
    writeOpensOf(live(file), 'EBUSY');
    expect(await service().save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(fs.readFileSync(live(file), 'utf8')).toBe(content(file));
    expect(fs.readdirSync(folder)).toEqual([file]);
  });

  it('still saves a workbook it may not open for writing (a read-only attribute)', async () => {
    const request = logIn('Log.xlsx');
    writeOpensOf(live('Log.xlsx'), 'EPERM');
    expect(await service().save(request)).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(fs.readFileSync(live('Log.xlsx'), 'utf8')).toBe('edited workbook');
  });

  it('reports busy, not a conflict, when the workbook is opened between the probe and the move', async () => {
    const request = logIn('Log.xlsx');
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === live('Log.xlsx')) throw failure('EBUSY');
      realRename(from, to);
    });
    expect(await service().save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(fs.readFileSync(live('Log.xlsx'), 'utf8')).toBe('original workbook');
  });
});

describe('reading never probes', () => {
  // A guard: stamp, read and settle never opened the workbook for writing before the probe existed either.
  it('opens the workbook for writing for no stamp, read or settle', async () => {
    logIn('Log.xlsx');
    const opens = writeOpensOf(live('Log.xlsx'));
    const logs = service();
    const at = { folder, file: 'Log.xlsx' };
    await logs.stamp(at);
    await logs.read(at, { sheet: 'Log', headerRow: 1 });
    await logs.settle?.({ ...at, kept: [] });
    expect(opens).toEqual([]);
  });

  it('opens it for writing during a save, so the guard above can see the probe', async () => {
    const request = logIn('Log.xlsx');
    const opens = writeOpensOf(live('Log.xlsx'));
    await service().save(request);
    expect(opens.length).toBeGreaterThan(0);
  });
});
