import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  busyLogSave, editLockIdentity, type EditLockOptions, editLocks, heldClaimFor, whoHasOpen, workbookKey,
} from '../../src/backend/qaLogEditLock';
import { excelOwnerBytes, nativeOwnerBytes } from '../../src/backend/qaLogOwnerBytes';
import { shareWithoutFileIdentity } from './qaLogNoFileIdentity';

let root: string;
let folder: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-lock-'));
  folder = path.join(root, 'share');
  fs.mkdirSync(folder);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const options = (more: Partial<EditLockOptions> = {}): EditLockOptions => ({
  user: 'me',
  host: 'pc1',
  profile: 'file:///profile-a',
  now: () => new Date(2026, 0, 5, 9, 7),
  ...more,
});

const excelSidecar = (file: string) => path.join(folder, `~$${file}`);
const nativeSidecar = (file: string) => path.join(folder, `.~lock.${file}#`);
const names = () => fs.readdirSync(folder).sort();
const NATIVE_ME = ',me,pc1,05.01.2026 09:07,file:///profile-a;';

/** A native lock as another LibreOffice would write it. */
const foreignNative = (user: string, host: string, profileUrl: string) =>
  nativeOwnerBytes({ user, host, at: new Date(2026, 0, 5, 9, 7), profileUrl });

function heldClaim(locks: ReturnType<typeof editLocks>, file: string) {
  const result = locks.acquire(folder, file);
  if (result.status !== 'held') throw new Error('expected held');
  return result.claim;
}

describe('acquire and release', () => {
  it.each(['log.xlsx', 'log.ods', 'LOG.XLSX'])('writes both lock files for %s', (file) => {
    expect(editLocks(options()).acquire(folder, file).status).toBe('held');
    expect(fs.readFileSync(nativeSidecar(file), 'utf8')).toBe(NATIVE_ME);
    expect(fs.readFileSync(excelSidecar(file))).toEqual(excelOwnerBytes('me'));
  });

  it.each(['log.xlsm', 'log.xls', 'log.csv'])('writes only the native lock for %s', (file) => {
    expect(editLocks(options()).acquire(folder, file).status).toBe('held');
    expect(fs.readFileSync(nativeSidecar(file), 'utf8')).toBe(NATIVE_ME);
    expect(fs.existsSync(excelSidecar(file))).toBe(false);
  });

  it('removes both lock files on release', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    expect(claim.files.map((held) => path.basename(held.path)).sort()).toEqual(['.~lock.log.xlsx#', '~$log.xlsx']);
    locks.release(claim);
    expect(names()).toEqual([]);
    expect(locks.active(folder, 'log.xlsx')).toBeUndefined();
  });

  it('reports the claim as active while held', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    expect(locks.active(folder, 'log.xlsx')).toEqual(claim);
  });

  it('leaves a replaced native lock alone on release, and still removes our own other file', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    const foreign = foreignNative('sam', 'pc2', 'file:///x');
    fs.writeFileSync(nativeSidecar('log.xlsx'), foreign);
    locks.release(claim);
    expect(fs.readFileSync(nativeSidecar('log.xlsx'))).toEqual(foreign);
    expect(fs.existsSync(excelSidecar('log.xlsx'))).toBe(false);
  });

  it('leaves a replaced owner file alone on release', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    const foreign = excelOwnerBytes('other');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    locks.release(claim);
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(fs.existsSync(nativeSidecar('log.xlsx'))).toBe(false);
  });

  /** Swap the lock for another editor's file (a new inode) just before release looks at its identity. */
  function swapOnFirstIdentityCheck(lockPath: string, replacement: Buffer) {
    const real = fs.lstatSync;
    let swapped = false;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
      if (!swapped && target === lockPath) {
        swapped = true;
        fs.rmSync(lockPath);
        fs.writeFileSync(lockPath, replacement);
      }
      return (real as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.lstatSync);
  }

  it('leaves a lock another editor put in place during release, and removes our other file', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    const foreign = foreignNative('sam', 'pc2', 'file:///x');
    swapOnFirstIdentityCheck(nativeSidecar('log.xlsx'), foreign);
    locks.release(claim);
    vi.restoreAllMocks();
    expect(fs.readFileSync(nativeSidecar('log.xlsx'))).toEqual(foreign);
    expect(fs.existsSync(excelSidecar('log.xlsx'))).toBe(false);
  });

  it('leaves a lock another editor put in place while a refused acquire rolls back', () => {
    const foreign = excelOwnerBytes('other');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    const foreignNativeBytes = foreignNative('sam', 'pc2', 'file:///x');
    swapOnFirstIdentityCheck(nativeSidecar('log.xlsx'), foreignNativeBytes);
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('busy');
    vi.restoreAllMocks();
    expect(fs.readFileSync(nativeSidecar('log.xlsx'))).toEqual(foreignNativeBytes);
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
  });

  it('does nothing when the lock files are already gone', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    for (const name of names()) fs.rmSync(path.join(folder, name));
    expect(() => locks.release(claim)).not.toThrow();
  });
});

describe('another holder', () => {
  it.each([
    ['another host', foreignNative('me', 'pc2', 'file:///profile-a')],
    ['another user', foreignNative('sam', 'pc1', 'file:///profile-a')],
    ['another profile', foreignNative('me', 'pc1', 'file:///profile-b')],
  ])('is busy and touches nothing for a native lock from %s', (_label, foreign) => {
    fs.writeFileSync(nativeSidecar('log.xlsx'), foreign);
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(fs.readFileSync(nativeSidecar('log.xlsx'))).toEqual(foreign);
    expect(names()).toEqual(['.~lock.log.xlsx#']);
  });

  it("is busy with the name when Excel's owner file is present, and removes what this call created", () => {
    const foreign = excelOwnerBytes('other');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'other' });
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(names()).toEqual(['~$log.xlsx']);
  });

  it('is busy without a name for an empty foreign file, and changes nothing', () => {
    fs.writeFileSync(excelSidecar('log.xlsx'), '');
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: undefined });
    expect(names()).toEqual(['~$log.xlsx']);
  });

  it('is busy for a foreign ~$ file on an .xlsm log, which gets no owner file of ours', () => {
    fs.writeFileSync(excelSidecar('log.xlsm'), excelOwnerBytes('other'));
    expect(editLocks(options()).acquire(folder, 'log.xlsm')).toEqual({ status: 'busy', by: 'other' });
    expect(names()).toEqual(['~$log.xlsm']);
  });

  it('keeps an adopted native lock when the other file is foreign', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    fs.rmSync(excelSidecar('log.xlsx'));
    fs.writeFileSync(excelSidecar('log.xlsx'), excelOwnerBytes('other'));
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(names()).toEqual(['.~lock.log.xlsx#', '~$log.xlsx']);
  });

  it('is busy for an owner file naming our own user from another host, and leaves it after release', () => {
    const foreign = excelOwnerBytes('me');
    fs.writeFileSync(excelSidecar('log.xlsx'), foreign);
    const locks = editLocks(options());
    expect(locks.acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(names()).toEqual(['~$log.xlsx']);
  });

  it('is busy for a second acquire of one workbook on one service', () => {
    const locks = editLocks(options());
    expect(locks.acquire(folder, 'log.xlsx').status).toBe('held');
    expect(locks.acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'me' });
  });
});

describe('publishing', () => {
  it('links a complete staged file into place, so a lock file is never empty', () => {
    const realLink = fs.linkSync;
    const seen: number[] = [];
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      expect(fs.existsSync(to)).toBe(false);
      seen.push(fs.statSync(from).size);
      realLink(from, to);
    });
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('held');
    expect(seen).toEqual([NATIVE_ME.length, 165]);
  });

  it('leaves no lock file when neither link nor copy works, and keeps the error', () => {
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
    expect(names().filter((name) => name.includes('log.xlsx'))).toEqual([]);
  });

  it('is busy and removes the native lock it created when someone takes ~$ between probe and link', () => {
    const realLink = fs.linkSync;
    const foreign = excelOwnerBytes('racer');
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to).includes('~$')) fs.writeFileSync(to, foreign);
      realLink(from, to);
    });
    expect(editLocks(options()).acquire(folder, 'log.xlsx')).toEqual({ status: 'busy', by: 'racer' });
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(foreign);
    expect(names()).toEqual(['~$log.xlsx']);
  });

  it('is busy when someone takes the native name between probe and link', () => {
    const realLink = fs.linkSync;
    const foreign = foreignNative('racer', 'pc9', 'file:///z');
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      fs.writeFileSync(to, foreign);
      realLink(from, to);
    });
    expect(editLocks(options()).acquire(folder, 'log.csv').status).toBe('busy');
    expect(fs.readFileSync(nativeSidecar('log.csv'))).toEqual(foreign);
    expect(names()).toEqual(['.~lock.log.csv#']);
  });
});

describe('on a share that cannot hard-link', () => {
  const cannotLink = () => {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
  };

  it('still holds both locks with the complete bytes', () => {
    cannotLink();
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('held');
    expect(fs.readFileSync(excelSidecar('log.xlsx'))).toEqual(excelOwnerBytes('me'));
    expect(fs.readFileSync(nativeSidecar('log.xlsx'), 'utf8')).toBe(NATIVE_ME);
    expect(names()).toEqual(['.~lock.log.xlsx#', '~$log.xlsx']);
  });

  it('is busy and leaves a pre-existing lock file untouched', () => {
    cannotLink();
    const foreign = foreignNative('racer', 'pc9', 'file:///z');
    fs.writeFileSync(nativeSidecar('log.xlsx'), foreign);
    expect(editLocks(options()).acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(fs.readFileSync(nativeSidecar('log.xlsx'))).toEqual(foreign);
  });
});

describe('a symlinked log', () => {
  const linked = () => {
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, 'log.xlsx'), 'x');
    fs.symlinkSync(path.join(real, 'log.xlsx'), path.join(folder, 'link.xlsx'));
    return real;
  };

  it('writes the lock files beside the real file, and none beside the link', () => {
    const real = linked();
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'link.xlsx');
    expect(fs.readdirSync(real).sort()).toEqual(['.~lock.log.xlsx#', 'log.xlsx', '~$log.xlsx']);
    expect(names()).toEqual(['link.xlsx']);
    locks.release(claim);
    expect(fs.readdirSync(real)).toEqual(['log.xlsx']);
  });

  it('is busy for a foreign lock beside the target', () => {
    const real = linked();
    fs.writeFileSync(path.join(real, '.~lock.log.xlsx#'), foreignNative('sam', 'pc2', 'file:///x'));
    expect(editLocks(options()).acquire(folder, 'link.xlsx')).toEqual({ status: 'busy', by: 'sam' });
    expect(fs.readdirSync(real).sort()).toEqual(['.~lock.log.xlsx#', 'log.xlsx']);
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
  it('adopts its own leftover lock files, whatever their time, without writing them again', () => {
    heldClaim(editLocks(options({ now: () => new Date(2025, 5, 1, 8, 0) })), 'log.xlsx');
    const before = fs.statSync(nativeSidecar('log.xlsx'));
    const fresh = editLocks(options());
    const claim = heldClaim(fresh, 'log.xlsx');
    expect(fs.statSync(nativeSidecar('log.xlsx')).ino).toBe(before.ino);
    fresh.release(claim);
    expect(names()).toEqual([]);
  });

  it('adopts a leftover native lock on a .csv log', () => {
    heldClaim(editLocks(options({ now: () => new Date(2025, 5, 1, 8, 0) })), 'log.csv');
    expect(editLocks(options()).acquire(folder, 'log.csv').status).toBe('held');
  });

  it('is busy for a leftover from another profile and leaves it', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    expect(editLocks(options({ profile: 'file:///profile-b' })).acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(names()).toEqual(['.~lock.log.xlsx#', '~$log.xlsx']);
  });

  it('writes both again when only the owner file is missing', () => {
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

describe('a holder does not ask about its own lock', () => {
  it('knows the claim it holds on a workbook until it releases it', () => {
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'log.xlsx');
    expect(heldClaimFor(folder, 'log.xlsx')).toBe(claim);
    expect(heldClaimFor(folder, 'other.xlsx')).toBeUndefined();
    locks.release(claim);
    expect(heldClaimFor(folder, 'log.xlsx')).toBeUndefined();
  });

  it('finds nobody else while its own lock files are intact', () => {
    heldClaim(editLocks(options()), 'log.xlsx');
    expect(whoHasOpen(folder, 'log.xlsx')).toBeNull();
  });

  it("still reports Excel's owner file beside its own native lock", () => {
    heldClaim(editLocks(options()), 'log.xlsm');
    fs.writeFileSync(excelSidecar('log.xlsm'), excelOwnerBytes('sam'));
    expect(whoHasOpen(folder, 'log.xlsm')).toBe('sam');
  });

  it('reports an owner file of the same name that replaced its own, though it names our user', () => {
    const claim = heldClaim(editLocks(options()), 'log.xlsx');
    fs.writeFileSync(`${excelSidecar('log.xlsx')}.new`, excelOwnerBytes('me'));
    fs.renameSync(`${excelSidecar('log.xlsx')}.new`, excelSidecar('log.xlsx'));
    expect(whoHasOpen(folder, 'log.xlsx')).toBe('me');
    expect(busyLogSave(folder, 'log.xlsx', claim)).toEqual({ status: 'later', reason: 'busy', by: 'me' });
  });

  it('reports a native lock rewritten in place with other bytes', () => {
    heldClaim(editLocks(options()), 'log.csv');
    fs.writeFileSync(nativeSidecar('log.csv'), foreignNative('sam', 'pc2', 'file:///x'));
    expect(whoHasOpen(folder, 'log.csv')).toBe('sam');
  });
});

describe('a leftover is ours only with every field present', () => {
  it('is never adopted by an identity with empty fields', () => {
    const blank = options({ user: '', host: '', profile: '' });
    heldClaim(editLocks({ ...blank, now: () => new Date(2025, 5, 1, 8, 0) }), 'log.csv');
    expect(editLocks(blank).acquire(folder, 'log.csv').status).toBe('busy');
  });

  it('is never adopted from a truncated lock', () => {
    fs.writeFileSync(nativeSidecar('log.csv'), ',me,pc1;');
    expect(editLocks(options({ profile: '' })).acquire(folder, 'log.csv').status).toBe('busy');
    expect(editLocks(options()).acquire(folder, 'log.csv').status).toBe('busy');
    expect(fs.readFileSync(nativeSidecar('log.csv'), 'utf8')).toBe(',me,pc1;');
  });
});

describe('the identity of one install', () => {
  const localFolder = (name: string) => {
    const at = path.join(root, name);
    fs.mkdirSync(at);
    return at;
  };
  const crashedIn = (identity: EditLockOptions) => heldClaim(editLocks(identity), 'log.xlsx');

  it('adopts its own leftover through an alias of its local folder', () => {
    const local = localFolder('local');
    fs.symlinkSync(local, path.join(root, 'alias'));
    crashedIn(editLockIdentity(local));
    expect(editLocks(editLockIdentity(path.join(root, 'alias'))).acquire(folder, 'log.xlsx').status).toBe('held');
  });

  it('never adopts the lock of a runtime with another local folder', () => {
    crashedIn(editLockIdentity(localFolder('first')));
    expect(editLocks(editLockIdentity(localFolder('second'))).acquire(folder, 'log.xlsx').status).toBe('busy');
    expect(names()).toEqual(['.~lock.log.xlsx#', '~$log.xlsx']);
  });

  it('keys the profile without case on Windows only', () => {
    const local = localFolder('Local');
    expect(editLockIdentity(local, 'win32').profile).toBe(pathToFileURL(fs.realpathSync(local)).href.toLowerCase());
    expect(editLockIdentity(local, 'linux').profile).toBe(pathToFileURL(fs.realpathSync(local)).href);
  });
});

describe('a share that cannot identify files', () => {
  const FILE = 'log.xlsx';

  it('does not call our own lock foreign while we hold it', () => {
    shareWithoutFileIdentity();
    const claim = heldClaim(editLocks(options()), FILE);
    expect(busyLogSave(folder, FILE, claim)).toBeUndefined();
    expect(whoHasOpen(folder, FILE)).toBeNull();
  });

  it('removes both lock files on release', () => {
    shareWithoutFileIdentity();
    const locks = editLocks(options());
    locks.release(heldClaim(locks, FILE));
    expect(names()).toEqual([]);
  });

  it('still reports a foreign file with other bytes at our lock name as busy', () => {
    shareWithoutFileIdentity();
    const claim = heldClaim(editLocks(options()), FILE);
    fs.writeFileSync(nativeSidecar(FILE), foreignNative('sam', 'pc9', 'file:///profile-b'));
    expect(busyLogSave(folder, FILE, claim)).toMatchObject({ reason: 'busy' });
  });

  it('leaves a foreign file with other bytes untouched on release', () => {
    shareWithoutFileIdentity();
    const locks = editLocks(options());
    const claim = heldClaim(locks, FILE);
    fs.writeFileSync(nativeSidecar(FILE), foreignNative('sam', 'pc9', 'file:///profile-b'));
    locks.release(claim);
    expect(names()).toEqual([`.~lock.${FILE}#`]);
  });
});
