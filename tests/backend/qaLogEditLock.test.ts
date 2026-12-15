import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EditLockOptions, editLocks, workbookKey } from '../../src/backend/qaLogEditLock';
import { excelOwnerBytes } from '../../src/backend/qaLogOwnerBytes';

let root: string;
let folder: string;
let intentDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-lock-'));
  folder = path.join(root, 'share');
  intentDir = path.join(root, 'intents');
  fs.mkdirSync(folder);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const options = (more: Partial<EditLockOptions> = {}): EditLockOptions => ({
  intentDir,
  user: 'me',
  host: 'pc1',
  profile: 'file:///profile-a',
  now: () => new Date(2026, 0, 5, 9, 7),
  ...more,
});

const excelSidecar = (file: string) => path.join(folder, `~$${file}`);
const nativeSidecar = (file: string) => path.join(folder, `.~lock.${file}#`);
const intentFiles = () =>
  fs.existsSync(intentDir) ? fs.readdirSync(intentDir).filter((name) => name.endsWith('.json')) : [];

function heldClaim(locks: ReturnType<typeof editLocks>, file: string) {
  const result = locks.acquire(folder, file);
  if (result.status !== 'held') throw new Error('expected held');
  return result.claim;
}

describe('acquire and release', () => {
  it('writes the Excel owner file for an .xlsx log', () => {
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('held');
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(excelOwnerBytes('me'));
    expect(fs.existsSync(nativeSidecar('log.xlsx'))).toBe(false);
  });

  it('writes the LibreOffice lock file for a .csv log', () => {
    expect(editLocks(options()).acquire(folder, 'log.csv').status).toBe('held');
    expect(fs.readFileSync(nativeSidecar('log.csv'), 'utf8')).toBe(',me,pc1,05.01.2026 09:07,file:///profile-a;');
    expect(fs.existsSync(excelSidecar('log.csv'))).toBe(false);
  });

  it('removes the owner file and the intent on release', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    expect(intentFiles()).toHaveLength(1);
    locks.release(claim);
    expect(fs.existsSync(excelSidecar('log.xlsx'))).toBe(false);
    expect(intentFiles()).toHaveLength(0);
    expect(locks.active(folder, 'log.xlsx')).toBeUndefined();
  });

  it('reports the claim as active while held', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    expect(locks.active(folder, 'log.xlsx')).toEqual(claim);
  });

  it('leaves an owner file with different bytes alone on release', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    const foreign = excelOwnerBytes('other');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    locks.release(claim);
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(intentFiles()).toHaveLength(0);
  });

  it('does nothing when the owner file is already gone', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    fs.rmSync(excelSidecar('log.xlsx'));
    expect(() => locks.release(claim)).not.toThrow();
    expect(intentFiles()).toHaveLength(0);
  });
});

describe('another holder', () => {
  it("is busy with the name when Excel's owner file is present, and changes nothing", () => {
    const foreign = excelOwnerBytes('other');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'other' });
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(intentFiles()).toHaveLength(0);
  });

  it('is busy without a name for an empty foreign file, and changes nothing', () => {
    fs.writeFileSync(excelSidecar('log.xlsx'), '');
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: undefined });
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toHaveLength(0);
  });

  it('probes both owner files: a foreign ~$ file blocks a .csv log', () => {
    fs.writeFileSync(excelSidecar('log.csv'), excelOwnerBytes('other'));
    expect(editLocks(options()).acquire(folder, 'log.csv')).toEqual({ status: 'busy', by: 'other' });
    expect(fs.existsSync(nativeSidecar('log.csv'))).toBe(false);
  });

  it('is busy for a second acquire of one workbook on one service', () => {
    const locks = editLocks(options());
    expect(locks.acquire(folder, 'log.xlsx').status).toBe('held');
    expect(locks.acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'me' });
  });
});

describe('publishing', () => {
  it('links a complete staged file into place, so the owner file is never empty', () => {
    const realLink = fs.linkSync;
    const seen: number[] = [];
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      expect(fs.existsSync(to)).toBe(false);
      seen.push(fs.statSync(from).size);
      realLink(from, to);
    });
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('held');
    expect(seen).toEqual([165]);
  });

  it('leaves no owner file or intent when neither link nor copy works, and keeps the error', () => {
    const failure = Object.assign(new Error('share cannot link'), { code: 'EIO' });
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw failure;
    });
    const realOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (flags === 'wx' && String(target).endsWith('~$log.xlsx')) throw failure;
      return realOpen(target, flags, mode);
    }) as typeof fs.openSync);
    let thrown: unknown;
    try {
      editLocks(options()).acquire(folder, 'log.xlsx');
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toContain('Could not write the owner file');
    expect(((thrown as Error).cause as Error).message).toContain('share cannot link');
    expect(fs.existsSync(excelSidecar('log.xlsx'))).toBe(false);
    expect(intentFiles()).toHaveLength(0);
  });

  it('is busy and removes its intent when someone takes the name between probe and link', () => {
    const realLink = fs.linkSync;
    const foreign = excelOwnerBytes('racer');
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      fs.writeFileSync(to, foreign);
      realLink(from, to);
    });
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'racer' });
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(intentFiles()).toHaveLength(0);
    expect(fs.readdirSync(folder)).toEqual(['~$log.xlsx']);
  });
});

describe('on a share that cannot hard-link', () => {
  const cannotLink = () => {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
  };

  it('still holds the lock with the complete owner bytes', () => {
    cannotLink();
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('held');
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(excelOwnerBytes('me'));
    expect(fs.readdirSync(folder)).toEqual(['~$log.xlsx']);
  });

  it('is busy and leaves a pre-existing owner file untouched', () => {
    cannotLink();
    const foreign = excelOwnerBytes('racer');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'racer' });
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(intentFiles()).toHaveLength(0);
  });
});

describe('workbookKey', () => {
  it('keeps the case on other platforms', () => {
    expect(workbookKey('/a/B', 'Log.xlsx', 'linux')).toBe(path.resolve('/a/B', 'Log.xlsx'));
  });

  it('lower-cases on Windows, where paths are case-insensitive', () => {
    expect(workbookKey('/a/B', 'Log.xlsx', 'win32')).toBe(path.resolve('/a/B', 'Log.xlsx').toLowerCase());
  });
});

describe('after a crash', () => {
  it('adopts its own leftover owner file without writing it again', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    const before = fs.statSync(excelSidecar('log.xlsx'));
    const fresh = editLocks(options());
    const claim = heldClaim(fresh, 'log.xlsx');
    expect(fs.statSync(excelSidecar('log.xlsx')).ino).toBe(before.ino);
    fresh.release(claim);
    expect(fs.existsSync(excelSidecar('log.xlsx'))).toBe(false);
    expect(intentFiles()).toHaveLength(0);
  });

  it('is busy and leaves an owner file with one changed byte', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    const changed = fs.readFileSync(excelSidecar('log.xlsx'));
    changed[163] = 0x21;
    fs.writeFileSync(excelSidecar('log.xlsx'), changed);
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(changed);
  });

  it('is busy when the intent came from another profile', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    const other = editLocks(options({ profile: 'file:///profile-b' }));
    expect(other.acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(fs.existsSync(excelSidecar('log.xlsx'))).toBe(true);
  });

  it('proceeds normally when an intent has no owner file', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    fs.rmSync(excelSidecar('log.xlsx'));
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('held');
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(excelOwnerBytes('me'));
  });
});

describe('stop', () => {
  it('refuses new acquires and resolves once every claim is released', async () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    let stopped = false;
    const done = locks.stop().then(() => {
      stopped = true;
    });
    expect(locks.acquire(folder, 'other.xlsx')).toEqual({ status: 'busy', by: undefined });
    await Promise.resolve();
    expect(stopped).toBe(false);
    locks.release(claim);
    await done;
    expect(stopped).toBe(true);
  });

  it('resolves at once when nothing is held', async () => {
    await editLocks(options()).stop();
  });
});
