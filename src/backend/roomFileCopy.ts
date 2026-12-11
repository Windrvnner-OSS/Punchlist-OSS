/**
 * Brings one file of an index run across from the data room (see `run` in documents.ts): copied into this PC's
 * working folder where there is one, or read where it is, with its fingerprint worked out from the bytes as they
 * arrive. What it needs from the document service comes in as a `RoomCopyPort`.
 */
import { checkFileStat } from './stableHash';
import { statKey, type FileStat } from './statKey';
import type { Fingerprint } from './fingerprintFile';
import fs from 'node:fs';
import path from 'node:path';
import { beginSha256 } from '../domain/sha256';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { errorText } from '../domain/result';
import { docIdFor } from '../domain/documentId';
import type { Folder as DealFolder } from '../domain/model';
import type { Listed } from './documents';
import { noted } from '../ports/errorNotes';
import { retryWhenBusy } from './nodeFolder';
import { makePrivateFolder, PRIVATE_FILE_MODE, temporaryFileName } from './temporaryFile.mjs';

/** What a file of a run came to: its fingerprint and local copy, or why it was left out or broke the run. */
export interface RoomBytes {
  hash: string | null;
  local: string | null;
  size: number;
  broke?: string;
  changing?: boolean;
  read?: boolean;
  unreadableId?: string;
}

/** What a run's file reads add up to: files and bytes brought, and the time spent reading. */
export type Tally = { reading: number; readFrom: number; readMs: number; bytes: number; brought: number };

/** What bringing a file across needs from the document service. */
export interface RoomCopyPort {
  /** the fingerprint known for a file, with the size and date it was worked out for */
  known(abs: string): Fingerprint | undefined;
  /** what is already kept of a file known by its fingerprint, when it need not be read again */
  cached(dealId: string, f: Listed, name: string, hash: string): Promise<RoomBytes | undefined>;
  /** a file's fingerprint, read where it is; null when it cannot be read */
  hashOf(abs: string, st: fs.Stats, failed: { code?: string }): string | null;
  /** remembers a file's fingerprint under its size and date */
  learned(abs: string, stat: FileStat, hash: string): void;
  /** whether a deal folder is still there on this PC */
  folderThere(dealId: string, folder: string): boolean;
  /** what a run that broke because the data room stopped answering says */
  away: string;
}

/**
 * Brings one file of a run across from the data room (into `into`, this PC's working folder for it, where there is
 * one), working out its fingerprint from the bytes as they arrive. The size describes the same bytes that produced
 * the fingerprint. `tally` counts what was brought and how long reading took.
 */
export async function bringFile(
  port: RoomCopyPort, dealId: string, file: { f: Listed; folder: DealFolder }, into: string | null, tally: Tally,
): Promise<RoomBytes> {
  const { f } = file;
  const name = path.basename(f.abs);
  const had = port.known(f.abs);
  // its details could not be read: it is named, not read
  if (f.unreadable) return { hash: null, local: null, size: 0 };
  const hash = had && statKey(had) === statKey(f) ? had.hash : null;
  const cached = hash && await port.cached(dealId, f, name, hash);
  if (cached) return cached;
  // no working folder on this PC: the file is read where it is
  if (!into) return readInPlace(port, f, tally);
  if (!tally.reading++) tally.readFrom = Date.now();
  try {
    return await copyAcross(port, dealId, file, hash, path.join(into, name), tally);
  } finally {
    if (!--tally.reading) tally.readMs += Date.now() - tally.readFrom;
  }
}

/** A file read where it is, with no working folder on this PC. */
function readInPlace(port: RoomCopyPort, f: Listed, tally: Tally): RoomBytes {
  let st: fs.Stats;
  try {
    st = fs.statSync(f.abs);
  } catch (error) {
    noted(error, 'reading a room file');
    return { hash: null, local: null, size: f.size };
  }
  const failed: { code?: string } = {};
  const got = port.hashOf(f.abs, st, failed);
  if (failed.code === 'FILE_CHANGED') return changingFile(f);
  if (got) {
    tally.brought++;
    tally.bytes += st.size;
  }
  return { hash: got, local: null, size: st.size, read: true };
}

/** A file copied to `local` on this PC, fingerprinted on the way; a copy that fails says which end failed. */
async function copyAcross(
  port: RoomCopyPort, dealId: string, { f, folder }: { f: Listed; folder: DealFolder }, hash: string | null,
  local: string, tally: Tally,
): Promise<RoomBytes> {
  // which end failed first: the data room being read, or this PC being written to
  let side: 'room' | 'pc' | null = null;
  try {
    try {
      makePrivateFolder(path.dirname(local));
    } catch (e) {
      side = 'pc';
      throw e;
    }
    const digest = beginSha256();
    let n = 0;
    const from = fs.createReadStream(f.abs, { highWaterMark: 1 << 20 });
    // written under a working name and moved into place when whole: a stop part way leaves no half copy under the
    // name of a whole one
    const staged = temporaryFileName(local);
    const to = fs.createWriteStream(staged, { mode: PRIVATE_FILE_MODE });
    from.once('error', () => { side ??= 'room'; });
    to.once('error', () => { side ??= 'pc'; });
    const fingerprint = new Transform({
      transform(chunk, _enc, cb) {
        digest.update(chunk);
        n += chunk.length;
        cb(null, chunk);
      },
    });
    await pipeline(from, fingerprint, to);
    checkFileStat(f.abs, f);
    try {
      retryWhenBusy(() => fs.renameSync(staged, local));
    } catch (e) {
      side = 'pc';                       // the copy was read whole: it is this PC that could not keep it
      throw e;
    }
    const copiedHash = digest.digest();
    tally.bytes += n;
    tally.brought++;
    // remembered under the size and date of the listing only if that is what came across: a file replaced since the
    // listing is read again next time
    if (n === f.size) port.learned(f.abs, f, copiedHash);
    return { hash: copiedHash, local, size: n, read: true };
  } catch (e) {
    noted(e, 'copying a room file');
    try {
      fs.rmSync(path.dirname(local), { recursive: true, force: true });
    } catch (cleanup) {
      noted(cleanup, 'removing a failed room copy');
    }
    return unbrought(port, dealId, folder, f, hash, side, e);
  }
}

/** #421: the next look retries a moving file without recording a failed read. */
function changingFile(f: Listed): RoomBytes {
  return { hash: null, local: null, size: f.size, changing: true };
}

/** A file that could not be brought across: left out and named, or the run broken, by which end failed and why. */
function unbrought(
  port: RoomCopyPort, dealId: string, folder: DealFolder, f: Listed, hash: string | null,
  side: 'room' | 'pc' | null, error: unknown,
): RoomBytes {
  const code = (error as { code?: string } | null)?.code ?? '';
  if (side === 'pc') {
    const broke = code === 'ENOSPC' ? 'This PC is out of disk space.'
      : 'The working folder on this PC could not be written to.';
    return { hash: null, local: null, size: f.size, broke: `${broke} ${errorText(error)}` };
  }
  // This one file cannot be read (it has gone since the listing, is locked, or may not be opened) and the folder is
  // still there: it is left out and named. Anything else is the data room not answering: the run stops there, and
  // is not taken for a finished one.
  const oneFile = ['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR', 'FILE_CHANGED'].includes(code);
  if (oneFile && port.folderThere(dealId, folder.path)) {
    if (code === 'FILE_CHANGED') return changingFile(f);
    return { hash: null, local: null, size: f.size, unreadableId: hash ? docIdFor(hash) : undefined };
  }
  return { hash: null, local: null, size: f.size, broke: `${port.away} ${errorText(error)}` };
}
