// @vitest-environment node
// #2451: A save holds the edit lock only while it writes, never while it prepares the edit, and checks it twice.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Converter } from '../../src/backend/convert';
import { type EditLockOptions, type EditLocks, editLocks } from '../../src/backend/qaLogEditLock';
import { excelOwnerBytes } from '../../src/backend/qaLogOwnerBytes';
import { archiveOf, sha256 } from '../../src/backend/qaLogFolder';
import { logCopyReceipt, publishRecovery, workingId } from '../../src/backend/qaLogReceipts';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { CSV_SHEET } from '../../src/domain/sheets';
import { shareWithoutFileIdentity } from './qaLogNoFileIdentity';
import { scaleWorkbook } from './qaLogScaleWorkbook';
import { content, STEPS, stubConverter } from './qaLogStubConverter';

let root: string;
let folder: string;
let scratch: string;
let was: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'open-check-'));
  folder = path.join(root, 'share');
  scratch = path.join(root, 'tmp');
  fs.mkdirSync(folder);
  fs.mkdirSync(scratch);
  was = process.env.TMPDIR;
  process.env.TMPDIR = scratch; // the save's working folder lands here, so a leak can be seen
});

afterEach(() => {
  vi.restoreAllMocks();
  if (was === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = was;
  fs.rmSync(root, { recursive: true, force: true });
});

const lockOptions = (): EditLockOptions => ({
  user: 'me',
  host: 'pc1',
  profile: 'file:///profile-a',
});
const LOG = 'Log.xlsx';
const sidecars = (names: string[]) => names.filter((name) => name.startsWith('~$') || name.startsWith('.~lock.'));
const here = () => sidecars(fs.readdirSync(folder)).sort();

function logIn(file = LOG) {
  fs.writeFileSync(path.join(folder, file), content(file));
  const sheet = file.endsWith('.csv') ? CSV_SHEET : 'Log';
  return { folder, file, sheet, steps: STEPS, stamp: sha256(fs.readFileSync(path.join(folder, file))) };
}

function service(convert: Converter, locks = editLocks(lockOptions())) {
  return { locks, logs: nodeQaLogs({ convert, locks, now: () => new Date(2026, 0, 5, 9, 7) }) };
}

const scratchLeft = () => fs.readdirSync(scratch);
/** The name start of the copy a save stages in the share before it moves the live workbook. */
const STAGE_PREFIX = '~punchlist-retained-stage-';

/** Edit locks that run `after` once each acquisition has taken its lock files, before the write goes on. */
function afterAcquire(after: () => void) {
  const locks = editLocks(lockOptions());
  const acquire = (dir: string, file: string) => {
    const held = locks.acquire(dir, file);
    after();
    return held;
  };
  return { ...locks, acquire };
}

/** The save gave its claim back: the same service takes the lock on `file` again. */
function expectFree(locks: EditLocks, file = LOG) {
  const again = locks.acquire(folder, file);
  expect(again.status).toBe('held');
  if (again.status === 'held') locks.release(again.claim);
}
const liveBytes = (file = LOG) => fs.readFileSync(path.join(folder, file), 'utf8');

describe('an early busy log', () => {
  it('takes no lock while preparing, and stops at the publish when a foreign owner file is present', async () => {
    const request = logIn();
    fs.writeFileSync(path.join(folder, `~$${LOG}`), excelOwnerBytes('sam'));
    const { convert, calls } = stubConverter();
    const result = await service(convert).logs.save(request);
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy', by: 'sam' } });
    expect(calls.edit).toBe(1);
    expect(scratchLeft()).toEqual([]);
    expect(liveBytes()).toBe('original workbook');
    expect(here()).toEqual([`~$${LOG}`]);
  });

  it('names nobody for an unreadable-name owner file and calls a changed stamp a conflict', async () => {
    const request = logIn();
    fs.writeFileSync(path.join(folder, `.~lock.${LOG}#`), '');
    const { logs } = service(stubConverter().convert);
    expect(await logs.save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    fs.rmSync(path.join(folder, `.~lock.${LOG}#`));
    const stale = { ...request, stamp: sha256(Buffer.from('something else')) };
    expect(await logs.save(stale)).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expect(here()).toEqual([]);
  });
});

describe('a late busy log', () => {
  it('stops at the save entry when the converter lets another program open the log', async () => {
    const request = logIn();
    const { convert, calls } = stubConverter(() => {
      fs.writeFileSync(path.join(folder, `.~lock.${LOG}#`), ',sam,pc2,05.01.2026 09:00,file:///x;');
    });
    const result = await service(convert).logs.save(request);
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy', by: 'sam' } });
    expect(calls.edit).toBe(1);
    expect(liveBytes()).toBe('original workbook');
    expect(fs.readdirSync(folder).sort()).toEqual([`.~lock.${LOG}#`, LOG]);
    expect(scratchLeft()).toEqual([]);
    expect(here()).toEqual([`.~lock.${LOG}#`]);
  });

  it('stops before the live workbook moves when an owner file appears between stage and move', async () => {
    const request = logIn();
    const real = fs.readdirSync;
    let injected = false;
    // The first listing of the share that shows the staged copy comes after the stage and before the move.
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, ...rest: unknown[]) => {
      const listed = (real as (...args: unknown[]) => unknown)(dir, ...rest);
      if (!injected && String(dir) === folder && String(listed).includes(STAGE_PREFIX)) {
        injected = true;
        fs.writeFileSync(path.join(folder, `~$${LOG}`), excelOwnerBytes('sam'));
      }
      return listed;
    }) as typeof fs.readdirSync);
    const result = await service(stubConverter().convert).logs.save(request);
    vi.restoreAllMocks();
    expect(injected).toBe(true);
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy', by: 'sam' } });
    expect(liveBytes()).toBe('original workbook');
    expect(fs.readdirSync(folder).sort()).toEqual([LOG, `~$${LOG}`]);
    expect(scratchLeft()).toEqual([]);
  });

  it('stops before it stages a copy when a lock file it holds is gone once the lock is taken', async () => {
    const request = logIn();
    const ownOffice = path.join(folder, `~$${LOG}`);
    const { logs } = service(stubConverter().convert, afterAcquire(() => fs.unlinkSync(ownOffice)));
    const staged: string[] = [];
    const mkdtemp = fs.mkdtempSync;
    vi.spyOn(fs, 'mkdtempSync').mockImplementation(((prefix: string, ...rest: unknown[]) => {
      if (path.basename(prefix).startsWith(STAGE_PREFIX)) staged.push(prefix);
      return (mkdtemp as (...args: unknown[]) => unknown)(prefix, ...rest);
    }) as typeof fs.mkdtempSync);
    const result = await logs.save(request);
    vi.restoreAllMocks();
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(staged).toEqual([]);
    expect(liveBytes()).toBe('original workbook');
    expect(fs.readdirSync(folder)).toEqual([LOG]);
  });

  it('is busy when an owner file appears while the edit is prepared', async () => {
    const request = logIn();
    const { convert } = stubConverter(() => {
      fs.writeFileSync(path.join(folder, `~$${LOG}`), excelOwnerBytes('sam'));
    });
    const result = await service(convert).logs.save(request);
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy', by: 'sam' } });
    expect(liveBytes()).toBe('original workbook');
    expect(fs.readFileSync(path.join(folder, `~$${LOG}`))).toEqual(excelOwnerBytes('sam'));
  });
});

describe('our own claim', () => {
  it('is taken for the write only, and gone afterwards', async () => {
    const request = logIn();
    const seen: string[][] = [];
    const { convert } = stubConverter(() => {
      seen.push(here());
    });
    const { logs, locks } = service(convert);
    const result = await logs.save(request);
    expect(result).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(seen).toEqual([[]]); // preparation takes no lock
    expect(liveBytes()).toBe('edited workbook');
    expect(here()).toEqual([]);
    expectFree(locks);
  });

  it('is released after a failure is thrown', async () => {
    const request = logIn();
    const { convert } = stubConverter(() => {
      throw new Error('converter crashed');
    });
    const { logs, locks } = service(convert);
    const result = await logs.save(request);
    expect(result).toMatchObject({ ok: false });
    expect(here()).toEqual([]);
    expectFree(locks);
    expect(scratchLeft()).toEqual([]);
  });

  it('keeps a second deal that links the same workbook out while the first one saves', async () => {
    const request = logIn();
    const { logs, locks } = service(stubConverter().convert);
    const first = locks.acquire(folder, LOG);
    expect(await logs.save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy', by: 'me' } });
    if (first.status === 'held') locks.release(first.claim);
    expect(await logs.save(request)).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(here()).toEqual([]);
  });
});

describe('a share that cannot identify files', () => {
  it('saves through the real path and leaves no lock file behind', async () => {
    shareWithoutFileIdentity();
    const request = logIn();
    const { convert } = stubConverter();
    const { logs } = service(convert);
    const result = await logs.save(request);
    expect(result).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(liveBytes()).toBe('edited workbook');
    expect(here()).toEqual([]);
  });
});

describe('reading never locks', () => {
  it('writes no owner file for a stamp, a read or a settle', async () => {
    const request = logIn();
    const { logs } = service(stubConverter().convert);
    const at = { folder, file: LOG };
    await logs.stamp(at);
    await logs.read(at, { sheet: 'Log', headerRow: 1 });
    await logs.settle?.({ ...at, kept: [] });
    expect(here()).toEqual([]);
    expect(request.stamp).toBe(sha256(fs.readFileSync(path.join(folder, LOG))));
  });
});

describe('the lock files by extension', () => {
  it.each([
    ['Log.xlsx', ['.~lock.Log.xlsx#', '~$Log.xlsx']],
    ['Log.ods', ['.~lock.Log.ods#', '~$Log.ods']],
    ['Log.xlsm', ['.~lock.Log.xlsm#']],
    ['Log.xls', ['.~lock.Log.xls#']],
    ['Log.csv', ['.~lock.Log.csv#']],
  ])('%s holds %j while the save writes, and none while it prepares', async (file, held) => {
    const request = logIn(file);
    const seen: string[][] = [];
    const prepared: string[][] = [];
    const real = { read: fs.readdirSync, exists: fs.existsSync };
    const record = () => {
      vi.restoreAllMocks(); // the listing below calls the same functions
      seen.push(here());
    };
    const { convert } = stubConverter(() => {
      prepared.push(here());
      vi.spyOn(fs, 'existsSync').mockImplementation(((target: fs.PathLike) => {
        if (String(target) === folder) record();
        return real.exists(target);
      }) as typeof fs.existsSync);
      vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, ...rest: unknown[]) => {
        if (String(dir) === folder) record();
        return (real.read as (...args: unknown[]) => unknown)(dir, ...rest);
      }) as typeof fs.readdirSync);
    }, file.endsWith('.csv'));
    const result = await service(convert).logs.save(request);
    vi.restoreAllMocks();
    expect(result).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(prepared.flat()).toEqual([]);
    expect(seen[0]).toEqual(held);
    expect(here()).toEqual([]);
  });
});

describe('a log saved as a new workbook beside it', () => {
  const asWorkbook = ['Log.xls', 'Log.csv'];
  it.each(asWorkbook)('%s is busy and writes nothing when a lock appears while it converts', async (file) => {
    const request = logIn(file);
    const { convert } = stubConverter(() => {
      fs.writeFileSync(path.join(folder, `.~lock.${file}#`), ',sam,pc2,05.01.2026 09:00,file:///x;');
    }, file.endsWith('.csv'));
    const { logs, locks } = service(convert);
    const result = await logs.save(request);
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy', by: 'sam' } });
    expect(fs.readdirSync(folder).sort()).toEqual([`.~lock.${file}#`, file]);
    fs.unlinkSync(path.join(folder, `.~lock.${file}#`)); // the other program closes the log
    expectFree(locks, file);
  });

  it('Log.xls stops as busy and writes no new workbook when its held lock file is gone once taken', async () => {
    const file = 'Log.xls';
    const request = logIn(file);
    const ownNative = path.join(folder, `.~lock.${file}#`);
    const { logs } = service(stubConverter().convert, afterAcquire(() => fs.unlinkSync(ownNative)));
    expect(await logs.save(request)).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(fs.readdirSync(folder)).toEqual([file]);
  });

  it.each(asWorkbook)('%s is written past our own held lock and gives it back', async (file) => {
    const request = logIn(file);
    const { logs, locks } = service(stubConverter(() => undefined, file.endsWith('.csv')).convert);
    const result = await logs.save(request);
    expect(result).toMatchObject({ ok: true, value: { status: 'written', archive: file, file: 'Log.xlsx' } });
    expect(fs.readdirSync(folder).sort()).toEqual([file, 'Log.xlsx'].sort());
    expectFree(locks, file);
  });
});

describe('a crash', () => {
  it('leaves a claim that a fresh service takes over at once, though its time differs', async () => {
    const request = logIn();
    const crashed = editLocks({ ...lockOptions(), now: () => new Date(2025, 5, 1, 8, 0) });
    expect(crashed.acquire(folder, LOG).status).toBe('held');
    expect(here()).toEqual([`.~lock.${LOG}#`, `~$${LOG}`]);
    const { logs } = service(stubConverter().convert, editLocks(lockOptions()));
    expect(await logs.save(request)).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(here()).toEqual([]);
  });
});

describe('a put-back of the live workbook while we hold the lock (2,500 rows)', () => {
  const live = () => path.join(folder, LOG);
  let original: Buffer;
  const dealSizeLog = () => {
    const request = logIn();
    original = Buffer.from(scaleWorkbook(2500));
    fs.writeFileSync(live(), original);
    return { ...request, stamp: sha256(original) };
  };
  /** The live workbook is back at its name with exactly `bytes`, and no lock file of ours is left. */
  const expectBack = (locks: ReturnType<typeof service>['locks'], bytes = original) => {
    expect(fs.existsSync(live())).toBe(true);
    expect(fs.readFileSync(live()).equals(bytes)).toBe(true);
    expect(here()).toEqual([]);
    expectFree(locks);
  };
  /** Run `after` once the save has moved the live workbook aside. */
  const afterMove = (after: (aside: string) => void) => {
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (String(from) === live() && path.dirname(String(to)) === folder) after(String(to));
    });
  };

  it('restores it when the move cannot be confirmed (defer)', async () => {
    const request = dealSizeLog();
    afterMove(() => {
      throw Object.assign(new Error('busy after the move'), { code: 'EBUSY' });
    });
    const { logs, locks } = service(stubConverter().convert);
    const result = await logs.save(request);
    vi.restoreAllMocks();
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expectBack(locks);
  });

  it('restores the moved bytes when they no longer match the checked copy', async () => {
    const request = dealSizeLog();
    const peer = Buffer.concat([original, Buffer.from('peer write')]);
    afterMove((aside) => fs.appendFileSync(aside, 'peer write'));
    const { logs, locks } = service(stubConverter().convert);
    const result = await logs.save(request);
    vi.restoreAllMocks();
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expectBack(locks, peer);
  });

  it('restores it when the archive copy fails after the move', async () => {
    const request = dealSizeLog();
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file).includes('01. Archive')) throw Object.assign(new Error('disk failed'), { code: 'EIO' });
      return (open as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    const { logs, locks } = service(stubConverter().convert);
    const result = await logs.save(request);
    vi.restoreAllMocks();
    expect(result).toMatchObject({ ok: false });
    expectBack(locks);
  });

  it('restores it when the publication is refused', async () => {
    const request = dealSizeLog();
    const link = fs.linkSync;
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (String(to) === live()) throw Object.assign(new Error('taken'), { code: 'EEXIST' });
      link(from, to);
    });
    const { logs, locks } = service(stubConverter().convert);
    const result = await logs.save(request);
    vi.restoreAllMocks();
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expectBack(locks);
  });

  it('restores an interrupted publication found at the save entry', async () => {
    const request = dealSizeLog();
    const source = path.join(folder, `${workingId(LOG)}.old`);
    const link = fs.linkSync;
    // Once our lock is in place, the workbook is found moved aside by a publication that was cut short.
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to);
      if (String(to) !== path.join(folder, `~$${LOG}`)) return;
      fs.renameSync(live(), source);
      logCopyReceipt(live(), source, request.stamp, { recovery: true }).start();
    });
    const { logs, locks } = service(stubConverter().convert);
    const result = await logs.save(request);
    vi.restoreAllMocks();
    if (!result.ok || result.value.status !== 'written') throw new Error(`not written: ${JSON.stringify(result)}`);
    // the restored workbook is the one the edit replaced: the dated copy holds it, byte for byte
    expectBack(locks, fs.readFileSync(live()));
    expect(sha256(fs.readFileSync(live()))).toBe(result.value.stamp);
    expect(fs.readFileSync(path.join(archiveOf(folder), result.value.archive)).equals(original)).toBe(true);
  });
});

describe('the restore check inside the exclusive write, while we hold the lock (2,500 rows)', () => {
  const live = () => path.join(folder, LOG);
  const original = Buffer.from(scaleWorkbook(2500));
  const moveAside = () => {
    fs.writeFileSync(live(), original);
    const source = path.join(folder, `${workingId(LOG)}.old`);
    fs.renameSync(live(), source);
    return source;
  };

  it('passes our own intact lock files and writes the workbook back', () => {
    const source = moveAside();
    const locks = editLocks(lockOptions());
    const held = locks.acquire(folder, LOG);
    let wrote = false;
    const write = (handle: number, bytes: Uint8Array) => {
      wrote = true;
      fs.writeFileSync(handle, bytes);
    };
    expect(publishRecovery(live(), source, sha256(original), 'restoring', lockOptions(), write)).toBe(true);
    expect(wrote).toBe(true);
    expect(fs.readFileSync(live()).equals(original)).toBe(true);
    if (held.status === 'held') locks.release(held.claim);
    expect(here()).toEqual([]);
  });

  it('writes past an owner file of our name that replaced ours before the write (LibreOffice: ours by name)', () => {
    const source = moveAside();
    const locks = editLocks(lockOptions());
    const held = locks.acquire(folder, LOG);
    const office = path.join(folder, `~$${LOG}`);
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file) === live()) {
        fs.writeFileSync(`${office}.new`, excelOwnerBytes('me'));
        fs.renameSync(`${office}.new`, office);
      }
      return (open as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    expect(publishRecovery(live(), source, sha256(original), 'restoring', lockOptions())).toBe(true);
    vi.restoreAllMocks();
    expect(fs.readFileSync(live()).equals(original)).toBe(true);
    if (held.status === 'held') locks.release(held.claim);
    expect(here()).toEqual([]);
  });

  it("defers when another editor's owner file replaces ours before the write", () => {
    const source = moveAside();
    const locks = editLocks(lockOptions());
    const held = locks.acquire(folder, LOG);
    const office = path.join(folder, `~$${LOG}`);
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file) === live()) fs.writeFileSync(office, excelOwnerBytes('sam'));
      return (open as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    expect(publishRecovery(live(), source, sha256(original), 'restoring', lockOptions())).toBe(false);
    vi.restoreAllMocks();
    expect(fs.existsSync(live())).toBe(false);
    if (held.status === 'held') locks.release(held.claim);
    expect(fs.readFileSync(office)).toEqual(excelOwnerBytes('sam'));
  });
});
