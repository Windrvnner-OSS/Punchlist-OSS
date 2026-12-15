// @vitest-environment node
// #2451: Lock files of this install left by a crash are ours by what they say, on every path that asks, and a
// restore of the live workbook outside a save holds the lock while it writes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editLockIdentity, editLocks, type EditLockOptions } from '../../src/backend/qaLogEditLock';
import { excelOwnerBytes, nativeOwnerBytes } from '../../src/backend/qaLogOwnerBytes';
import { logCopyReceipt, workingId, workingPrefix } from '../../src/backend/qaLogReceipts';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { sha256 } from '../../src/domain/sha256';
import { content, STEPS, stubConverter } from './qaLogStubConverter';

let root: string;
let folder: string;
let identity: EditLockOptions;
let was: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-leftover-'));
  folder = path.join(root, 'share');
  fs.mkdirSync(folder);
  fs.mkdirSync(path.join(root, 'local'));
  fs.mkdirSync(path.join(root, 'tmp'));
  identity = editLockIdentity(path.join(root, 'local'));
  was = process.env.TMPDIR;
  process.env.TMPDIR = path.join(root, 'tmp');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (was === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = was;
  fs.rmSync(root, { recursive: true, force: true });
});

const LOG = 'Log.xlsx';
const ORIGINAL = Buffer.from(content(LOG));
const live = (file = LOG) => path.join(folder, file);
const native = (file = LOG) => path.join(folder, `.~lock.${file}#`);
const office = (file = LOG) => path.join(folder, `~$${file}`);
const here = () => fs.readdirSync(folder).filter((name) => /^(~\$|\.~lock\.)/.test(name)).sort();
const pendingReceipts = () => fs.readdirSync(folder).filter((name) => name.endsWith('.pending'));

/** A new run of this install (a fresh process): the identity is built again from the same local folder. */
const restarted = (convert = stubConverter().convert) =>
  nodeQaLogs({ convert, locks: editLocks(editLockIdentity(path.join(root, 'local'))) });

/** The native lock this install wrote before it crashed, written here as bytes, as a new process finds it. */
function crashedNative(file = LOG) {
  const at = new Date(2025, 5, 1, 8, 0);
  fs.writeFileSync(native(file), nativeOwnerBytes({ ...identity, at, profileUrl: identity.profile }));
}

/** A save cut off after the live workbook moved aside: a retained copy and its recovery receipt. */
function interruptedSave() {
  const source = path.join(folder, `${workingId(LOG)}.old`);
  fs.writeFileSync(source, ORIGINAL);
  logCopyReceipt(live(), source, sha256(ORIGINAL), { recovery: true }).start();
}

const request = (file = LOG) => {
  fs.writeFileSync(live(file), content(file));
  return { folder, file, sheet: 'Log', steps: STEPS, stamp: sha256(Buffer.from(content(file))) };
};

describe('our own leftover lock files beside a missing log', () => {
  it('do not stop a stamp from restoring it, and are gone afterwards', async () => {
    crashedNative();
    fs.writeFileSync(office(), excelOwnerBytes(identity.user));
    interruptedSave();
    expect(await restarted().stamp({ folder, file: LOG })).toEqual({ ok: true, value: sha256(ORIGINAL) });
    expect(fs.readFileSync(live())).toEqual(ORIGINAL);
    expect(here()).toEqual([]);
  });

  it('do not stop a save from restoring it and writing the edit', async () => {
    crashedNative();
    fs.writeFileSync(office(), excelOwnerBytes(identity.user));
    interruptedSave();
    const saving = { folder, file: LOG, sheet: 'Log', steps: STEPS, stamp: sha256(ORIGINAL) };
    const saved = await restarted().save(saving);
    expect(saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(fs.readFileSync(live(), 'utf8')).toBe('edited workbook');
    expect(here()).toEqual([]);
  });
});

describe('an identity whose lock file would not read back as ours', () => {
  it('fails the save, not as busy by ourselves, and leaves no lock file', async () => {
    const logs = nodeQaLogs({ convert: stubConverter().convert, locks: editLocks({ ...identity, host: '' }) });
    const result = await logs.save(request());
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(fs.readFileSync(live())).toEqual(ORIGINAL);
    expect(here()).toEqual([]);
  });
});

describe('a lone owner file of our name', () => {
  it('is adopted by the next save and removed with the lock', async () => {
    const saving = request();
    fs.writeFileSync(office(), excelOwnerBytes(identity.user));
    expect(await restarted().save(saving)).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(here()).toEqual([]);
  });
});

describe('a log saved as a new workbook beside it', () => {
  it.each(['Log.xls', 'Log.xlsb'])('%s is saved past our own leftover native lock', async (file) => {
    const saving = request(file);
    crashedNative(file);
    expect(await restarted().save(saving)).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(here()).toEqual([]);
  });
});

describe('a restore outside a save', () => {
  /** The lock files beside the log each time the live name is opened to be written. */
  function locksWhileWriting(): string[][] {
    const seen: string[][] = [];
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, ...rest: unknown[]) => {
      if (String(file) === live() && flags !== 'r') seen.push(here());
      return (open as (...args: unknown[]) => number)(file, flags, ...rest);
    }) as typeof fs.openSync);
    return seen;
  }

  it('holds our lock while it writes the workbook back, and gives it back', async () => {
    interruptedSave();
    const seen = locksWhileWriting();
    expect(await restarted().stamp({ folder, file: LOG })).toEqual({ ok: true, value: sha256(ORIGINAL) });
    expect(seen).toEqual([[`.~lock.${LOG}#`, `~$${LOG}`]]);
    expect(here()).toEqual([]);
  });

  it('is skipped while another editor holds the lock, and keeps its recovery intent', async () => {
    interruptedSave();
    const foreign = nativeOwnerBytes({ user: 'sam', host: 'pc2', at: new Date(), profileUrl: 'file:///x' });
    fs.writeFileSync(native(), foreign);
    expect(await restarted().stamp({ folder, file: LOG })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(fs.existsSync(live())).toBe(false);
    expect(fs.readFileSync(native())).toEqual(foreign);
    expect(here()).toEqual([`.~lock.${LOG}#`]);
    expect(pendingReceipts().filter((name) => name.startsWith(workingPrefix(LOG)))).toHaveLength(1);
  });

  it('takes no lock when there is nothing to restore', async () => {
    const link = fs.linkSync;
    const placed: string[] = [];
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      placed.push(path.basename(String(to)));
      link(from, to);
    });
    expect(await restarted().stamp({ folder, file: LOG })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(placed).toEqual([]);
    expect(here()).toEqual([]);
  });
});
