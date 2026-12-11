import fs from 'node:fs';
import path from 'node:path';
import { chained, copiedFields, isKind } from '../domain/errors';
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

export function publishedStamp(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export type PublishedRead = { bytes: Buffer; stamp: string };

export function readAndFlushPublished(file: string, durableStamp?: string): PublishedRead {
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile()) throw new Error(`Not a regular published file: ${file}`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!samePublishedFile(entry, opened)) throw new Error(`Published file changed: ${file}`);
    const bytes = fs.readFileSync(fd);
    if (BigInt(bytes.length) !== opened.size) throw new Error(`Published file read was incomplete: ${file}`);
    const stamp = publishedStamp(opened);
    // Windows placement flushes the staged file or exclusive copy on its original write handle.
    if (process.platform !== 'win32' && stamp !== durableStamp) {
      fs.fsyncSync(fd);
      flushPublishedDirectory(path.dirname(file));
    }
    if (!samePublishedFile(opened, fs.lstatSync(file, { bigint: true }))) {
      throw new Error(`Published file changed: ${file}`);
    }
    return { bytes, stamp };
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
      copyWithoutReplacing(temporary, target, { created, keepPartial: true, stoppedShort, mode, retainUnflushed });
    } catch (copyError) {
      throw chained(`Exclusive copy after link failed: ${String(error)}`, copyError);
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

/** Keep the flushed staging inode alive until its final link and parent are durable. */
class LinkedWriterIdentity {
  private pinned?: { fd: number; stat: fs.BigIntStats };

  pin(temporary: string) {
    this.close();
    try {
      const fd = fs.openSync(temporary, 'r');
      try {
        this.pinned = { fd, stat: fs.fstatSync(fd, { bigint: true }) };
      } catch (error) {
        this.closeDescriptor(fd);
        throw error;
      }
    } catch (error) {
      noted(error, 'Pinning the flushed staging file');
    }
  }

  stamp(target: string): string | undefined {
    if (!this.pinned) return undefined;
    try {
      const { fd, stat } = this.pinned;
      const linked = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      // Linking and discarding the staging name update ctime. A copy is a different inode.
      if (stat.size !== linked.size || stat.mtimeNs !== linked.mtimeNs ||
          !current || !samePublishedFile(linked, current)) return undefined;
      return publishedStamp(linked);
    } catch (error) {
      noted(error, 'Checking the linked recovery input identity');
      return undefined;
    }
  }

  close() {
    if (!this.pinned) return;
    this.closeDescriptor(this.pinned.fd);
    this.pinned = undefined;
  }

  private closeDescriptor(fd: number) {
    try {
      fs.closeSync(fd);
    } catch (error) {
      noted(error, 'Closing the pinned staging file');
    }
  }
}

export function publishExclusiveBytes(
  dir: string, name: string, bytes: Uint8Array, stageAndPlace: StageAndPlace,
  mode: number | undefined, flushes: WriterFlushes, verified?: (stamp: string) => void,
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
  const identity = verified && process.platform !== 'win32' ? new LinkedWriterIdentity() : undefined;
  try {
    const place = (temp: string, target: string) => {
      identity?.pin(temp);
      placePublishedBytes(temp, target, created, stoppedShort, mode, retainUnflushed);
    };
    stageAndPlace(name, bytes, place, path.join(dir, 'sealed-working'), () => !published);
    flushPublishedDirectory(dir);
    const stamp = identity?.stamp(path.join(dir, name));
    if (stamp) verified?.(stamp);
  } catch (error) {
    // A name over 255 ASCII characters exceeds the component limit on every platform. Windows reports
    // ENOENT from the copy fallback, so the length decides, not the error code.
    const limit = !/[^\x00-\x7f]/.test(name) && name.length > 255 ? ' (name limit 255)' : '';
    const phase = published ? 'after' : 'before';
    const failure = new BytePlacementError(phase, error, shortLength, held);
    throw chained(`Publishing ${path.join(dir, name)}${limit}`, failure);
  } finally {
    identity?.close();
  }
}

