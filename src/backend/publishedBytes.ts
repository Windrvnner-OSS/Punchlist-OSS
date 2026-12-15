import fs from 'node:fs';
import path from 'node:path';
import { chained, copiedFields, isKind } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { copyWithoutReplacing } from './temporaryFile.mjs';

export function flushDirectory(dir: string) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Windows exposes file flush but Node cannot prove directory-entry survival there. */
export function flushPublishedDirectory(dir: string) {
  if (process.platform !== 'win32') flushDirectory(dir);
}

function samePublishedFile(earlier: fs.BigIntStats, later: fs.BigIntStats): boolean {
  return later.isFile() && earlier.dev === later.dev && earlier.ino === later.ino &&
    earlier.size === later.size && earlier.mtimeNs === later.mtimeNs && earlier.ctimeNs === later.ctimeNs;
}

export function readAndFlushPublished(file: string): Buffer {
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile()) throw new Error(`Not a regular published file: ${file}`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!samePublishedFile(entry, opened)) throw new Error(`Published file changed: ${file}`);
    const bytes = fs.readFileSync(fd);
    // Windows placement flushes the staged file or exclusive copy on its original write handle.
    if (process.platform !== 'win32') {
      fs.fsyncSync(fd);
      flushPublishedDirectory(path.dirname(file));
    }
    if (!samePublishedFile(opened, fs.lstatSync(file, { bigint: true }))) {
      throw new Error(`Published file changed: ${file}`);
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/** Keep one Windows writer handle and one receipt-retry proof per folder. Older copies need fresh placement. */
export class WriterFlushes {
  private held?: { file: string; fd: number };
  private flushed?: { file: string; stat: fs.BigIntStats };

  retain(file: string, fd: number): void {
    const previous = this.held;
    this.held = { file, fd };
    if (this.flushed?.file === file) this.flushed = undefined;
    if (previous) fs.closeSync(previous.fd);
  }

  retry(file: string): boolean {
    if (this.held?.file !== file) {
      if (this.flushed?.file !== file) return false;
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return !!current && samePublishedFile(this.flushed.stat, current);
    }
    const { fd } = this.held;
    const before = fs.fstatSync(fd, { bigint: true });
    fs.fsyncSync(fd);
    this.release(file);
    const after = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!after || !samePublishedFile(before, after)) throw new Error(`Published file changed: ${file}`);
    this.flushed = { file, stat: after };
    return true;
  }

  release(file: string): void {
    if (this.flushed?.file === file) this.flushed = undefined;
    if (this.held?.file !== file) return;
    const { fd } = this.held;
    this.held = undefined;
    fs.closeSync(fd);
  }
}

/** A failed copy may already have exposed bytes. Retrying that placement step is not safe. */
class BytePlacementError extends Error {
  constructor(
    readonly phase: 'before' | 'after', detail: unknown,
    readonly shortLength?: number, readonly needsWriterFlush = false,
  ) {
    super('Exclusive byte placement', { cause: detail });
    Object.assign(this, copiedFields(detail));
  }
}

export function bytePlacementPhase(error: unknown): 'before' | 'after' {
  const detail = error instanceof Error ? error.cause : null;
  return detail instanceof BytePlacementError ? detail.phase : 'after';
}

export function stoppedShortLength(error: unknown): number | undefined {
  const detail = error instanceof Error ? error.cause : null;
  return detail instanceof BytePlacementError ? detail.shortLength : undefined;
}

export function needsWriterFlush(error: unknown): boolean {
  const detail = error instanceof Error ? error.cause : null;
  return detail instanceof BytePlacementError && detail.needsWriterFlush;
}

function placePublishedBytes(
  temporary: string, target: string, created: () => void, stoppedShort: (length: number) => void,
  mode?: number, retainUnflushed?: (fd: number) => void,
) {
  try {
    fs.linkSync(temporary, target);
  } catch (error) {
    if (isKind(error, 'EEXIST')) throw error;
    try {
      copyWithoutReplacing(temporary, target, { created, stoppedShort, mode, retainUnflushed });
    } catch (copyError) {
      throw chained(`Exclusive copy after link failed: ${errorText(error)}`, copyError);
    }
    noted(error, 'Linking published bytes before successful exclusive copy');
    return;
  }
  created();
}

export type StageAndPlace = (
  name: string, data: string | Uint8Array, place?: (temporary: string, target: string) => void,
  stage?: string, canRetry?: () => boolean,
) => void;

export function publishExclusiveBytes(
  dir: string, name: string, bytes: Uint8Array, stageAndPlace: StageAndPlace,
  mode: number | undefined, flushes: WriterFlushes,
): void {
  let published = false;
  let shortLength: number | undefined;
  const stoppedShort = (length: number) => { shortLength = length; };
  const created = () => { published = true; };
  let held = false;
  const retain = (fd: number) => {
    held = true;
    try {
      flushes.retain(path.join(dir, name), fd);
    } catch (error) {
      noted(error, 'Closing a superseded exclusive writer handle');
    }
  };
  const retainUnflushed = process.platform === 'win32' ? retain : undefined;
  try {
    const place = (temp: string, target: string) =>
      placePublishedBytes(temp, target, created, stoppedShort, mode, retainUnflushed);
    stageAndPlace(name, bytes, place, path.join(dir, 'sealed-working'), () => !published);
    flushPublishedDirectory(dir);
  } catch (error) {
    // A name over 255 ASCII characters exceeds the component limit on every platform. Windows reports
    // ENOENT from the copy fallback, so the length decides, not the error code.
    const limit = !/[^\x00-\x7f]/.test(name) && name.length > 255 ? ' (name limit 255)' : '';
    const phase = published ? 'after' : 'before';
    const failure = new BytePlacementError(phase, error, shortLength, held);
    throw chained(`Publishing ${path.join(dir, name)}${limit}`, failure);
  }
}


export function withPublishedFile<T>(
  file: string, flags: string | number, mode: number | undefined, use: (fd: number) => T,
): T {
  const fd = fs.openSync(file, flags, mode);
  let result: T;
  try {
    result = use(fd);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch (closeError) {
      noted(closeError, `Closing ${file} after failed publication`);
    }
    throw error;
  }
  fs.closeSync(fd);
  return result;
}

/** The operating system copies a file of any size in blocks; COPYFILE_EXCL never replaces an existing name. */
function copyPublishedFile(temporary: string, target: string): void {
  fs.copyFileSync(temporary, target, fs.constants.COPYFILE_EXCL);
  withPublishedFile(target, 'r+', undefined, (fd) => fs.fsyncSync(fd));
}

/** Place a finished file at a name nothing holds: linked there, or copied where links are refused (never replacing). */
export function publishExclusiveFile(target: string, temporary: string): void {
  try {
    fs.linkSync(temporary, target);
  } catch (error) {
    if (isKind(error, 'EEXIST')) throw error;
    noted(error, `Linking a published file at ${target}`);
    try {
      copyPublishedFile(temporary, target);
    } catch (copyError) {
      if (isKind(copyError, 'EEXIST')) throw copyError;
      throw chained(`Exclusive copy to ${target}`, copyError);
    }
  }
  try {
    flushPublishedDirectory(path.dirname(target));
  } catch (error) {
    throw chained(`Flushing the published file's directory at ${target}`, error);
  }
}
