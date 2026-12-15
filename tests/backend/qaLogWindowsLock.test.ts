// @vitest-environment node
// #2451: On Windows each lock file is created new with delete-on-close and its descriptor is held until release,
// so the OS removes the file when the app closes it or dies. Elsewhere the lock files are placed as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EditLockOptions, editLocks } from '../../src/backend/qaLogEditLock';
import { excelOwnerBytes, nativeOwnerBytes } from '../../src/backend/qaLogOwnerBytes';

let root: string;
let folder: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-lock-'));
  folder = path.join(root, 'share');
  fs.mkdirSync(folder);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const options = (platform: NodeJS.Platform): EditLockOptions => ({
  user: 'me',
  host: 'pc1',
  profile: 'file:///profile-a',
  now: () => new Date(2026, 0, 5, 9, 7),
  platform,
});
const LOG = 'log.xlsx';
const native = () => path.join(folder, `.~lock.${LOG}#`);
const owner = () => path.join(folder, `~$${LOG}`);
const names = () => fs.readdirSync(folder).sort();
/** _O_TEMPORARY, which libuv (src/win/fs.c) turns into FILE_FLAG_DELETE_ON_CLOSE. */
const DELETE_ON_CLOSE = 0x40;
const { O_RDWR, O_CREAT, O_EXCL } = fs.constants;

/** Every open of a lock file, with its flags. */
function lockOpens() {
  const realOpen = fs.openSync;
  const seen: { name: string; flags: fs.OpenMode }[] = [];
  vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const name = path.basename(String(target));
    if (name.startsWith('.~lock.') || name.startsWith('~$')) seen.push({ name, flags });
    return realOpen(target, flags, mode);
  }) as typeof fs.openSync);
  return seen;
}

function held(locks: ReturnType<typeof editLocks>) {
  const result = locks.acquire(folder, LOG);
  if (result.status !== 'held') throw new Error(`expected held, got ${JSON.stringify(result)}`);
  return result.claim;
}

describe('creating the lock files', () => {
  it('on Windows creates each one new, read-write, with delete-on-close, and keeps its descriptor', () => {
    const opens = lockOpens();
    const link = vi.spyOn(fs, 'linkSync');
    const claim = held(editLocks(options('win32')));
    const created = O_RDWR | O_CREAT | O_EXCL | DELETE_ON_CLOSE;
    expect(opens.filter(({ flags }) => typeof flags === 'number')).toEqual([
      { name: `.~lock.${LOG}#`, flags: created }, { name: `~$${LOG}`, flags: created },
    ]);
    expect(link).not.toHaveBeenCalled();
    const sizes = claim.files.map((file) => fs.fstatSync(file.fd as number).size);
    expect(sizes).toEqual([fs.readFileSync(native()).length, 165]);
    expect(fs.readFileSync(owner())).toEqual(excelOwnerBytes('me'));
  });

  it('elsewhere places them as before and keeps no descriptor', () => {
    const opens = lockOpens();
    const claim = held(editLocks(options('linux')));
    expect(claim.files.map((file) => [path.basename(file.path), file.fd])).toEqual([
      [`.~lock.${LOG}#`, undefined], [`~$${LOG}`, undefined],
    ]);
    expect(opens.some(({ flags }) => typeof flags === 'number')).toBe(false);
  });

  it('closes the descriptor and keeps the error when a lock file cannot be written', () => {
    const close = vi.spyOn(fs, 'closeSync');
    const realWrite = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (typeof target === 'number') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return Reflect.apply(realWrite, fs, [target, ...rest]);
    }) as typeof fs.writeFileSync);
    let thrown: unknown;
    try {
      editLocks(options('win32')).acquire(folder, LOG);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toContain('Could not write the owner file');
    expect(((thrown as Error).cause as Error).message).toBe('disk full');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('on Windows reads a lock name still pending deletion as busy, not as a failure', () => {
    // Our own released lock, which an antivirus scanner still holds open: its name stays until the scanner closes it
    const ours = { user: 'me', host: 'pc1', at: new Date(), profileUrl: 'file:///profile-a' };
    fs.writeFileSync(native(), nativeOwnerBytes(ours));
    const realOpen = fs.openSync;
    const tried: fs.OpenMode[] = [];
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (String(target) !== native()) return realOpen(target, flags, mode);
      tried.push(flags);
      throw Object.assign(new Error('delete pending'), { code: 'EPERM' });
    }) as typeof fs.openSync);
    expect(editLocks(options('win32')).acquire(folder, LOG)).toEqual({ status: 'busy', by: undefined });
    expect(tried[0]).toBe(O_RDWR | O_CREAT | O_EXCL | DELETE_ON_CLOSE);
  });
});

describe('releasing them', () => {
  it('on Windows closes each descriptor it holds instead of removing the file by name', () => {
    const locks = editLocks(options('win32'));
    const claim = held(locks);
    const close = vi.spyOn(fs, 'closeSync');
    const unlink = vi.spyOn(fs, 'unlinkSync');
    locks.release(claim);
    expect(close.mock.calls.map(([fd]) => fd)).toEqual(expect.arrayContaining(claim.files.map((file) => file.fd)));
    expect(unlink).not.toHaveBeenCalled();
    // The OS removes a delete-on-close file when its last descriptor closes; on Linux the flag is O_CREAT.
    expect(names()).toEqual(process.platform === 'win32' ? [] : [`.~lock.${LOG}#`, `~$${LOG}`]);
  });

  it('still closes its descriptor, and leaves untouched a lock file that replaced its own by rename', () => {
    const locks = editLocks(options('win32'));
    const claim = held(locks);
    const foreign = excelOwnerBytes('other');
    fs.writeFileSync(`${owner()}.new`, foreign);
    fs.renameSync(`${owner()}.new`, owner());
    const close = vi.spyOn(fs, 'closeSync');
    locks.release(claim);
    expect(close.mock.calls.map(([fd]) => fd)).toContain(claim.files[1]?.fd);
    expect(fs.readFileSync(owner())).toEqual(foreign);
  });

  it('on Windows removes an adopted leftover by name once it reads as ours', () => {
    fs.writeFileSync(owner(), excelOwnerBytes('me'));
    const locks = editLocks(options('win32'));
    const claim = held(locks);
    expect(claim.files.map((file) => [path.basename(file.path), file.created])).toEqual([
      [`.~lock.${LOG}#`, true], [`~$${LOG}`, false],
    ]);
    expect(claim.files[1]?.fd).toBeUndefined();
    locks.release(claim);
    expect(fs.existsSync(owner())).toBe(false);
  });
});
