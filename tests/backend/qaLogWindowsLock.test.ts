// @vitest-environment node
// #2451: On Windows each lock file is created new with delete-on-close and its descriptor is held until release,
// so the OS removes the file when the app closes it or dies. Elsewhere the lock files are placed as before.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EditLockOptions, editLocks } from '../../src/backend/qaLogEditLock';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { inUseByAnotherProgram } from '../../src/backend/qaLogInUse';
import { excelOwnerBytes, nativeOwnerBytes } from '../../src/backend/qaLogOwnerBytes';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { startChildAwaitingMessage } from '../childMessage';
import { processWait } from '../deadlines';
import { startChild } from '../processChild';
import { processDeadlines } from '../setup/processDeadlines';
import { type ErrorNote, installErrorNotes } from '../../src/ports/errorNotes';
import { later } from './qaLogFolderFixture';
import { STEPS, stubConverter } from './qaLogStubConverter';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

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
  it('on Windows closes each descriptor it holds instead of removing the file by name', async () => {
    const locks = editLocks(options('win32'));
    const claim = held(locks);
    const close = vi.spyOn(fs, 'closeSync');
    const unlink = vi.spyOn(fs, 'unlinkSync');
    locks.release(claim);
    expect(close.mock.calls.map(([fd]) => fd)).toEqual(expect.arrayContaining(claim.files.map((file) => file.fd)));
    expect(unlink).not.toHaveBeenCalled();
    // The OS removes a delete-on-close file when its last descriptor closes; on Linux the flag is O_CREAT.
    // a scanner may hold a released file for a moment, so Windows is waited for
    if (process.platform === 'win32') await vi.waitFor(() => expect(names()).toEqual([]), processWait);
    else expect(names()).toEqual([`.~lock.${LOG}#`, `~$${LOG}`]);
  });

  // A rename over a held lock file is refused on Windows (see the real-process block), so this one runs elsewhere.
  if (process.platform !== 'win32') {
    it('closes its descriptor and does not remove by name a lock file that replaced its own by rename', () => {
      const locks = editLocks(options('win32'));
      const claim = held(locks);
      const foreign = excelOwnerBytes('other');
      fs.writeFileSync(`${owner()}.new`, foreign);
      fs.renameSync(`${owner()}.new`, owner());
      const close = vi.spyOn(fs, 'closeSync');
      const notes: ErrorNote[] = [];
      installErrorNotes((note) => notes.push(note));
      try {
        locks.release(claim);
      } finally {
        installErrorNotes(undefined);
      }
      expect(close.mock.calls.map(([fd]) => fd)).toContain(claim.files[1]?.fd);
      expect(fs.readFileSync(owner())).toEqual(foreign);
      expect(notes.map((note) => note.text).join('\n')).toContain('not removed by name');
    });

    // On Windows the close removes a file rewritten in place; elsewhere nothing removes it, so only the note shows.
    it('says the close may have removed a lock file rewritten in place, not that it was left untouched', () => {
      const locks = editLocks(options('win32'));
      const claim = held(locks);
      fs.writeFileSync(owner(), excelOwnerBytes('other'));
      const notes: ErrorNote[] = [];
      installErrorNotes((note) => notes.push(note));
      try {
        locks.release(claim);
      } finally {
        installErrorNotes(undefined);
      }
      const text = notes.map((note) => note.text).join('\n');
      expect(text).toContain('closing our handle on it removes it when it is the file we created');
      expect(text).not.toContain('untouched');
    });
  }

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

// #2451: The Windows behaviours themselves, run by the cli-windows part "qa-lock". They are defined on Windows only,
// so no other platform reports them as skipped.
if (process.platform === 'win32') {
  describe('on Windows, against real processes', () => {
    let child: string;

    beforeAll(async () => {
      child = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lock-holder-')), 'child.mjs');
      const bundle = await rolldown({ input: 'tests/backend/qaLogLockHolderChild.ts', platform: 'node' });
      try {
        await bundle.write({ file: child, format: 'esm' });
      } finally {
        await bundle.close();
      }
    });

    afterAll(() => {
      if (child) fs.rmSync(path.dirname(child), { recursive: true, force: true });
    });

    /** A child process that holds the lock on `file` and has reached `at`: 'held', or 'moved' during a save. */
    async function holderAt(file: string, mode: 'hold' | 'save') {
      const at = mode === 'hold' ? 'held' : 'moved';
      const { child: holder, message } = startChildAwaitingMessage({
        name: `lock holder (${mode})`,
        kind: 'fork',
        file: child,
        args: [folder, file, mode],
        options: { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      }, `The lock holder exited before it reached ${at}`);
      expect(await message).toBe(at);
      return holder;
    }

    it('lets other programs read the held lock files, and the OS removes them when the holder is killed', async () => {
      fs.writeFileSync(path.join(folder, LOG), 'original workbook');
      const holder = await holderAt(LOG, 'hold');
      expect(fs.readFileSync(owner())).toEqual(excelOwnerBytes('me'));
      expect(fs.readFileSync(native(), 'utf8')).toMatch(/^,me,pc1,/);
      await holder.stop('hard');
      await vi.waitFor(() => expect(names()).toEqual([LOG]), processWait);
    });

    it('refuses a rename over a held lock file, keeps our file, and removes it at release', async () => {
      const locks = editLocks(options('win32'));
      const claim = held(locks);
      fs.writeFileSync(`${owner()}.new`, excelOwnerBytes('other'));
      // libuv renames with MoveFileExW, which cannot replace a file that still has open handles
      expect(() => fs.renameSync(`${owner()}.new`, owner())).toThrow(expect.objectContaining({ code: 'EPERM' }));
      expect(fs.readFileSync(owner())).toEqual(excelOwnerBytes('me'));
      locks.release(claim);
      await vi.waitFor(() => expect(names()).toEqual([`~$${LOG}.new`]), processWait);
    });

    it('restores the workbook at the next save after a save is killed once the workbook moved aside', async () => {
      fs.writeFileSync(path.join(folder, LOG), 'original workbook');
      const holder = await holderAt(LOG, 'save');
      expect(fs.existsSync(path.join(folder, LOG))).toBe(false);
      await holder.stop('hard');
      await vi.waitFor(() => expect(names().filter(isLockFile)).toEqual([]), processWait);
      later(); // the aside is a minute old, so the save may restore it
      const locks = editLocks(options('win32'));
      const claim = held(locks);
      const was = sha256(Buffer.from('original workbook'));
      const edit = { folder, file: LOG, bytes: Buffer.from('next edit'), was, at: new Date(2026, 0, 5, 9, 8) };
      try {
        expect(saveLog({ ...edit, claim, identity: locks.identity })).toMatchObject({ status: 'written' });
      } finally {
        locks.release(claim);
      }
      expect(fs.readFileSync(path.join(folder, LOG), 'utf8')).toBe('next edit');
    });

    it('stops a save as busy while another program holds the workbook with read sharing only', async () => {
      const request = logIn('Log.xlsm');
      const workbook = path.join(folder, 'Log.xlsm');
      const excel = await shareReadHolder(workbook);
      expect(inUseByAnotherProgram(workbook)).toBe(true);
      expect(await logs().save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
      expect(fs.readFileSync(workbook, 'utf8')).toBe('original workbook');
      expect(names()).toEqual(['Log.xlsm']);
      await excel.stop('hard');
      expect(await logs().save(request)).toMatchObject({ ok: true, value: { status: 'written' } });
    });

    it('still saves a workbook with the read-only attribute', async () => {
      const request = logIn(LOG);
      fs.chmodSync(path.join(folder, LOG), 0o444);
      try {
        expect(await logs().save(request)).toMatchObject({ ok: true, value: { status: 'written' } });
        expect(fs.readFileSync(path.join(folder, LOG), 'utf8')).toBe('edited workbook');
      } finally {
        writableAll(folder); // a read-only file would stop the folder's removal
      }
    });
  });
}

const isLockFile = (name: string) => name.startsWith('.~lock.') || name.startsWith('~$');

function logIn(file: string) {
  fs.writeFileSync(path.join(folder, file), 'original workbook');
  const stamp = sha256(fs.readFileSync(path.join(folder, file)));
  return { folder, file, sheet: 'Log', steps: STEPS, stamp };
}

const logs = () => nodeQaLogs({
  convert: stubConverter().convert,
  locks: editLocks(options(process.platform)),
  now: () => new Date(2026, 0, 5, 9, 7),
});

/**
 * #2451: Excel's handle on an open workbook: read-write with read sharing only. Node cannot open a file so, so a
 * PowerShell child holds it (System.IO.FileShare.Read) until it is stopped.
 */
async function shareReadHolder(workbook: string) {
  let opened: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const script = [
    "$f = [IO.File]::Open($env:LOCK_WORKBOOK, 'Open', 'ReadWrite', 'Read')",
    "[Console]::Out.WriteLine('held')",
    '[Console]::Out.Flush()',
    'Start-Sleep 600',
  ].join('; ');
  const holder = startChild({
    name: 'PowerShell holding the workbook with read sharing',
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    options: { env: { ...process.env, LOCK_WORKBOOK: workbook } },
    onOutput: (stream, text) => {
      if (stream === 'stdout' && text.includes('held')) opened();
    },
  });
  const ended = holder.result.then(({ code, stderr }) => {
    throw new Error(`PowerShell exited with ${code} before it held the workbook\n${stderr}`);
  });
  await Promise.race([ready, ended]);
  return holder;
}

function writableAll(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    fs.chmodSync(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o777 : 0o666);
  }
}
