import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { busyLogSave, type EditLockOptions, editLocks, whoHasOpen } from '../../src/backend/qaLogEditLock';
import { excelOwnerBytes } from '../../src/backend/qaLogOwnerBytes';

let root: string;
let folder: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-lock-link-'));
  folder = path.join(root, 'share');
  fs.mkdirSync(folder);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const options = (): EditLockOptions => ({ user: 'me', host: 'pc1', profile: 'file:///profile-a' });

function heldClaim(locks: ReturnType<typeof editLocks>, file: string) {
  const result = locks.acquire(folder, file);
  if (result.status !== 'held') throw new Error('expected held');
  return result.claim;
}

/** #2451: the owner file's format follows the resolved workbook, not the link's extension. */
describe('a link whose extension differs from its target', () => {
  const alias = (linkName: string, realName: string) => {
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, realName), 'x');
    fs.symlinkSync(path.join(real, realName), path.join(folder, linkName));
    return real;
  };

  it('takes only the native lock for an xlsx link to an xlsm target, and releases and retakes it', () => {
    const real = alias('alias.xlsx', 'real.xlsm');
    const locks = editLocks(options());
    const claim = heldClaim(locks, 'alias.xlsx');
    expect(fs.readdirSync(real).sort()).toEqual(['.~lock.real.xlsm#', 'real.xlsm']);
    locks.release(claim);
    expect(fs.readdirSync(real)).toEqual(['real.xlsm']);
    locks.release(heldClaim(locks, 'alias.xlsx'));
    expect(fs.readdirSync(real)).toEqual(['real.xlsm']);
  });

  it('takes both lock files for an xlsm link to an xlsx target, and treats them as ours', () => {
    const real = alias('alias.xlsm', 'real.xlsx');
    const locks = editLocks(options());
    const identity = { user: 'me', host: 'pc1', profile: 'file:///profile-a' };
    const claim = heldClaim(locks, 'alias.xlsm');
    expect(fs.readdirSync(real).sort()).toEqual(['.~lock.real.xlsx#', 'real.xlsx', '~$real.xlsx']);
    expect(whoHasOpen(folder, 'alias.xlsm', identity)).toBeNull();
    expect(busyLogSave(folder, 'alias.xlsm', identity)).toBeUndefined();
    locks.release(claim);
    expect(fs.readdirSync(real)).toEqual(['real.xlsx']);
  });

  it('is busy for a foreign owner file beside the xlsx target of an xlsm link', () => {
    const real = alias('alias.xlsm', 'real.xlsx');
    fs.writeFileSync(path.join(real, '~$real.xlsx'), excelOwnerBytes('sam'));
    expect(editLocks(options()).acquire(folder, 'alias.xlsm')).toEqual({ status: 'busy', by: 'sam' });
    expect(fs.readdirSync(real).sort()).toEqual(['real.xlsx', '~$real.xlsx']);
  });
});
