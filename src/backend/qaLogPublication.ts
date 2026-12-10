import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { fileClaimAt, placeWithoutReplacing } from './temporaryFile.mjs';

/** A peer that claims the live name first keeps it. */
export function claimLog(source: string, at: string): boolean {
  try {
    placeWithoutReplacing(source, at);
    return true;
  } catch (error) {
    expected(error, 'EEXIST');
    return false;
  }
}

export function restoreWorkingLog(aside: string, at: string): boolean {
  if (!claimLog(aside, at)) return false;
  tidy(aside);
  return true;
}

export function finishLogSave(at: string, aside: string, published: boolean, archived: boolean) {
  if (!aside || !fs.existsSync(aside)) return;
  try {
    if (!published && !fs.existsSync(at) && restoreWorkingLog(aside, at)) return;
    if (archived) tidy(aside);
  } catch (error) {
    noted(error, `restoring the saved log at ${aside}`);
  }
}

export function moveLiveLog(at: string, aside: string): boolean {
  try {
    fs.renameSync(at, aside);
    return true;
  } catch (error) {
    expected(error, 'EBUSY', 'EPERM', 'EACCES', 'ENOENT');
    return false;
  }
}

/** A working file held by another program stays for the next save to tidy. */
export function tidy(file: string) {
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    noted(error, 'removing a temporary file');
  }
}

export type CreatedCopy = { name: string; file: string; claim: fs.BigIntStats };

/**
 * writes a new file under the first free name: "<base><ext>", then "<base> (2)<ext>" and so on; never replaces one. The
 * name is claimed first, with an exclusive open: from then on the file there is this call's own (no copy is ever
 * replaced or renamed over), and a failure to claim takes nothing away (#21). The bytes go through the claimed handle,
 * and the copy counts as written only when the handle closes cleanly and the name still holds that file. A write that
 * fails part-way (a share that drops) takes away only that file, so no version is ever a partial one.
 */
export function createLogCopy(dir: string, base: string, ext: string, bytes: Uint8Array): CreatedCopy {
  for (let k = 1; ; k++) {
    const name = `${base}${k > 1 ? ` (${k})` : ''}${ext}`;
    const at = path.join(dir, name);
    let fd: number;
    try {
      fd = fs.openSync(at, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && k <= 99) continue;
      throw error;   // nothing was claimed, so nothing is taken away
    }
    let mine: fs.BigIntStats | undefined;
    try {
      mine = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, bytes);
      const open = fd;
      fd = -1;   // a closed handle's number may be given to another file: it is never used again
      fs.closeSync(open);
      if (fileClaimAt(at, mine) === 'other') throw new Error('Another file took the name of the copy being written');
      return { name, file: at, claim: mine };
    } catch (error) {
      takeAway(at, fd, mine);
      throw error;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch (error) {
          noted(error, 'closing a file');
        }
      }
    }
  }
}
/**
 * Empties the file claimed as `fd` (if its handle is still open), which only touches that file, then removes `at` if it
 * is still that file. A file another PC put there since (even one given a freed file number) stays. Where a share
 * cannot tell files apart, an empty file stays: the next save moves on to the next name.
 */
function takeAway(at: string, fd: number, claimed: fs.BigIntStats | undefined): void {
  if (fd >= 0) {
    try {
      fs.ftruncateSync(fd, 0);
    } catch (error) {
      noted(error, 'truncating a file');
    }
  }
  try {
    if (claimed && fileClaimAt(at, claimed) === 'same') fs.rmSync(at);
  } catch (error) {
    noted(error, 'removing a claimed file'); /* the share is gone: the next save finds the name taken and moves on */
  }
}
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const logHash = (file: string) => sha256(fs.readFileSync(file));

export function asideName(tmp: string, archiveName: string, hash: string): string {
  return `${tmp.slice(0, -4)}.${sha256(Buffer.from(archiveName))}.${hash}.old`;
}

export function checkedLog(at: string, was: string): Buffer | undefined {
  try {
    const bytes = fs.readFileSync(at);
    return sha256(bytes) === was ? bytes : undefined;
  } catch (error) {
    expected(error, 'ENOENT');
    return undefined;
  }
}

/**
 * #278: Withdraw a redundant archive through the existing retained-edit path. If a peer saves during
 * withdrawal, put the same file back without replacing anything. A refusal leaves a recoverable copy.
 */
export function retireUnchangedArchive(at: string, copy: CreatedCopy, hash: string, aside: string): void {
  try {
    if (fs.existsSync(aside) || logHash(copy.file) !== hash || !checkedLog(at, hash)) return;
    if (fileClaimAt(copy.file, copy.claim) !== 'same') return;
    fs.renameSync(copy.file, aside);
    const ownDuplicate = fileClaimAt(aside, copy.claim) === 'same' && logHash(aside) === hash && checkedLog(at, hash);
    // Do not unlink the recovery copy merely because the live name still has the same bytes.
    if (ownDuplicate) return;
    if (claimLog(aside, copy.file)) {
      tidy(aside);
      return;
    }
    noted(new Error(`Another file took the archive name. The checked workbook remains at ${aside}`),
      'retiring an unused Q&A archive copy');
  } catch (error) {
    noted(error, `retiring an unused Q&A archive copy at ${copy.file} (retained path: ${aside})`);
  }
}
