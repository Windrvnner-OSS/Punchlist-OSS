// @vitest-environment node
// #2451: A CSV log open in another editor is not replaced by a new workbook: the save waits, as an .xls does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { editLockIdentity, editLocks } from '../../src/backend/qaLogEditLock';
import { nativeOwnerBytes } from '../../src/backend/qaLogOwnerBytes';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { sha256 } from '../../src/domain/sha256';
import { CSV_SHEET } from '../../src/domain/sheets';
import { content, STEPS, stubConverter } from './qaLogStubConverter';

const FILE = 'Log.csv';
let root: string;
let folder: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-wait-'));
  folder = path.join(root, 'share');
  fs.mkdirSync(folder);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const nativeLock = () => path.join(folder, `.~lock.${FILE}#`);
const names = () => fs.readdirSync(folder).sort();

function csvLog() {
  fs.writeFileSync(path.join(folder, FILE), content(FILE));
  return { folder, file: FILE, sheet: CSV_SHEET, steps: STEPS, stamp: sha256(Buffer.from(content(FILE))) };
}

describe('a CSV log saved as a new workbook', () => {
  it('is busy before it prepares anything while another editor has the log open', async () => {
    const request = csvLog();
    const lock = nativeOwnerBytes({ user: 'sam', host: 'pc2', at: new Date(), profileUrl: 'file:///x' });
    fs.writeFileSync(nativeLock(), lock);
    let converted = false;
    const { convert } = stubConverter(() => {
      converted = true;
    }, true);
    const logs = nodeQaLogs({ convert, locks: editLocks(editLockIdentity(root)) });
    const result = await logs.save(request);
    expect(result).toMatchObject({ ok: true, value: { status: 'later', reason: 'busy', by: 'sam' } });
    expect(converted).toBe(false); // the wait comes before the edit is prepared
    expect(names()).toEqual([nativeLock().split('/').pop(), FILE].sort());
  });

  it('is written past our own crash-leftover lock file', async () => {
    const request = csvLog();
    const identity = editLockIdentity(root);
    const at = new Date(2025, 5, 1, 8, 0);
    fs.writeFileSync(nativeLock(), nativeOwnerBytes({ ...identity, at, profileUrl: identity.profile }));
    const logs = nodeQaLogs({ convert: stubConverter(undefined, true).convert, locks: editLocks(identity) });
    const result = await logs.save(request);
    expect(result).toMatchObject({ ok: true, value: { status: 'written', archive: FILE, file: 'Log.xlsx' } });
  });

  it('is busy and writes no workbook when its held lock file is gone once taken', async () => {
    const request = csvLog();
    const locks = editLocks(editLockIdentity(root));
    const acquire: typeof locks.acquire = (dir, file) => {
      const held = locks.acquire(dir, file);
      fs.unlinkSync(nativeLock());
      return held;
    };
    const logs = nodeQaLogs({ convert: stubConverter(undefined, true).convert, locks: { ...locks, acquire } });
    const result = await logs.save(request);
    expect(result).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(names()).toEqual([FILE]);
  });
});
