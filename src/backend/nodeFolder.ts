/** A folder on disk. An append is forced to disk before it returns. */
import fs from 'node:fs';
import { sameJournalFileFields, sameJournalIdentity, sameJournalMetadata } from './journalFolder';
import type { JournalCursor, JournalFolder, JournalRead, ObserveAppend } from './journalFolder';
import type { LockableFolder } from './folder';
import { control } from '../control';
import { chained, expected, isKind } from '../domain/errors';
import {
  flushDirectory, flushPublishedDirectory, publishExclusiveBytes, publishExclusiveFile, readAndFlushPublished,
  WriterFlushes, type StageAndPlace,
} from './publishedBytes';
import { sweepPrivateSaveTemps } from './startSweep';
import { insideRoot } from './insideRoot';
import { noted, notedUnless } from '../ports/errorNotes';
import { makePrivateFolder, placeWithoutReplacing, PRIVATE_FILE_MODE, replaceFile } from './temporaryFile.mjs';

const busy = (error: unknown) => isKind(error, 'EBUSY', 'EPERM', 'EACCES');
/** wait without giving up the thread: the folder's calls return their result, they do not promise it */
export const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Retry each matching failure within the wait budget. By default, only a busy or locked file is retried. */
export function retryWhenBusy<T>(
  step: () => T, waits: readonly number[] = control.timings.busyFileWaits, retry = busy,
): T {
  const left = [...waits];
  for (;;) {
    try {
      return step();
    } catch (error) {
      const ms = left.shift();
      if (!retry(error) || ms === undefined) throw error;
      pause(ms);
    }
  }
}

/**
 * Write all of `text`: a nearly full disk may take only part of one write without an error, and the rest is written
 * after it. A write that takes nothing throws, so a short write is never reported as saved (#126).
 */
function writeAll(fd: number, text: string) {
  const bytes = Buffer.from(text, 'utf8');
  for (let done = 0; done < bytes.length;) {
    const written = fs.writeSync(fd, bytes, done, bytes.length - done);
    if (written <= 0) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    done += written;
  }
}

/** What `nodeFolder` adds to a lockable folder: a move, and a whole file published once under a name. */
type NodeFolder = JournalFolder & LockableFolder & Required<Pick<LockableFolder, 'move'>> & {
  publishExclusive(name: string, text: string): void;
  publishExclusiveBytes(name: string, bytes: Uint8Array): void;
  publishExclusiveFile(name: string, tempPath: string): void;
  readPublishedBytes(name: string): Buffer | null;
  writeDurable(name: string, text: string): void;
  removeDurable(name: string): void;
  publishedHint(name: string): string | null;
  sweepWorkingFiles(): Promise<void>;
  retryWriterFlush(name: string): boolean;
  releaseWriterFlush(name: string): void;
};

/**
 * Force a folder's own entry list to the disk, so a file just linked into it survives a power cut. Windows cannot
 * open a folder to sync it and answers EISDIR, EPERM or EACCES; there the link is as safe as the file system makes it.
 */
function syncFolder(dir: string) {
  try {
    flushDirectory(dir);
  } catch (error) {
    expected(error, 'EBUSY', 'EPERM', 'EACCES', 'EISDIR');
  }
}

/**
 * `private` (the default) is this PC's own app folder: made and written for its owner only. `shared` is the team folder
 * the person's sync client owns: made and written with the default modes, as any other file of theirs.
 */
type FolderAccess = 'private' | 'shared';

function truncateFile(file: string, size: number, mode?: number): void {
  const fd = fs.openSync(file, 'r+', mode);
  try {
    fs.ftruncateSync(fd, size);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function restAfterFullWait(name: string, waits: readonly number[], resting: Map<string, number>): void {
  // Busy-file rest decision: an empty schedule never exhausts a retry budget and does not start a rest.
  // A file that refused the whole wait is only tried once per access during its rest.
  if (Date.now() >= (resting.get(name) ?? 0) && waits.length) {
    resting.set(name, Date.now() + control.timings.busyFileRest);
  }
}

function folderRetry(waits: readonly number[]) {
  const resting = new Map<string, number>(); // File name to the end of its retry rest.
  // The steps of one write share one retry budget.
  // An access that starts during rest can never renew it, even if its first attempt ends after expiry.
  const budget = (name: string) => Date.now() < (resting.get(name) ?? 0) ? undefined : [...waits];
  function waitForRetry(name: string, left: number[] | undefined, error: unknown): boolean {
    if (!busy(error)) return false;
    const ms = left?.shift();
    if (ms !== undefined) {
      pause(ms);
      return true;
    }
    if (left) restAfterFullWait(name, waits, resting);
    return false;
  }
  // Retry a step only while it has changed nothing.
  const whenFree = <T,>(name: string, left: number[] | undefined, step: () => T): T => {
    for (;;) {
      try {
        const result = step();
        resting.delete(name);
        return result;
      } catch (error) {
        if (!waitForRetry(name, left, error)) throw error;
      }
    }
  };
  return { budget, whenFree };
}

/** Inspect the append boundary without loading the preceding log. */
function hasTornTail(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  return withOpenFile(fd, file, () => {
    const { size } = regularFileStat(fd, file);
    if (!size) return false;
    const tail = Buffer.alloc(1);
    if (fs.readSync(fd, tail, 0, 1, size - 1n) !== 1) {
      throw new Error(`The file changed while checking its last byte: ${file}`);
    }
    return tail[0] !== 10;
  });
}

function fileVersion({ dev, ino, size, mtimeNs, ctimeNs }: fs.BigIntStats) {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

function readIfPresent<T>(file: string, read: (file: string) => T): T | null {
  try {
    return read(file);
  } catch (error) {
    expected(error, 'ENOENT');
    return null;
  }
}

function folderStaging(
  at: (name: string) => string, mode: number | undefined,
  budget: ReturnType<typeof folderRetry>['budget'], whenFree: ReturnType<typeof folderRetry>['whenFree'],
): StageAndPlace {
  return (name, data, place, stage, canRetry = () => true) => {
    const left = budget(name);
    replaceFile(at(name), data, {
      place, stage, mode,
      attempt: (step) => whenFree(name, left, () => {
        try {
          step();
        } catch (error) {
          if (left && !canRetry()) left.length = 0;
          throw error;
        }
      }),
    });
  };
}

/** #757: A file name stays inside its folder; '../x' and absolute names are refused, never followed. */
function insideFolder(dir: string): (name: string) => string {
  return (name) => {
    const file = insideRoot(dir, name);
    if (file === null) throw new Error(`The file name ${JSON.stringify(name)} is outside its folder: ${dir}`);
    return file;
  };
}

function publishedOperations(
  dir: string, access: FolderAccess, mode: number | undefined, stageAndPlace: StageAndPlace,
  readWhenFree: <T>(name: string, read: (file: string) => T) => T | null,
): Pick<NodeFolder, 'publishExclusiveBytes' | 'publishExclusiveFile' | 'sweepWorkingFiles' |
  'publishedHint' | 'retryWriterFlush' | 'releaseWriterFlush' | 'readPublishedBytes' |
  'writeDurable' | 'removeDurable'> {
  const at = insideFolder(dir);
  const flushes = new WriterFlushes();
  return {
    publishExclusiveBytes: (name, bytes) => publishExclusiveBytes(dir, name, bytes, stageAndPlace, mode, flushes),
    publishExclusiveFile: (name, tempPath) => publishExclusiveFile(at(name), tempPath),
    sweepWorkingFiles: async () => {
      if (access === 'private') await sweepPrivateSaveTemps(dir);
    },
    publishedHint: (name) => {
      const entry = fs.lstatSync(at(name), { bigint: true, throwIfNoEntry: false });
      if (!entry?.isFile()) return null;
      return fileVersion(entry);
    },
    retryWriterFlush: (name) => flushes.retry(at(name)),
    releaseWriterFlush: (name) => flushes.release(at(name)),
    readPublishedBytes: (name) => readWhenFree(name, (file) => {
      flushes.retry(file);
      return readAndFlushPublished(file);
    }),
    writeDurable: (name, text) => {
      stageAndPlace(name, text);
      flushPublishedDirectory(dir);
    },
    removeDurable: (name) => {
      flushes.release(at(name));
      fs.rmSync(at(name), { force: true });
      flushPublishedDirectory(dir);
    },
  };
}

function regularFileStat(fd: number, file: string): fs.BigIntStats {
  let stat: fs.BigIntStats;
  try {
    stat = fs.fstatSync(fd, { bigint: true });
  } catch (error) {
    throw chained(`Inspecting opened file: ${file}`, error);
  }
  if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  return stat;
}

function withOpenFile<T>(fd: number, file: string, use: () => T): T {
  let result: T;
  try {
    result = use();
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch (closeError) {
      noted(closeError, `Closing ${file} after a failure`);
    }
    throw error;
  }
  fs.closeSync(fd);
  return result;
}

function cursorFromStat({ dev, ino, size, mtimeNs, ctimeNs }: fs.BigIntStats): JournalCursor {
  return { dev, ino, size: Number(size), mtimeNs, ctimeNs };
}

function journalStat(fd: number, file: string): JournalCursor {
  return cursorFromStat(regularFileStat(fd, file));
}

// A dangling link can refuse an open with ENOENT even though the journal path is occupied.
function openJournalForRead(file: string): number | null {
  try {
    return fs.openSync(file, 'r');
  } catch (error) {
    expected(error, 'ENOENT');
    let entry: fs.Stats | undefined;
    try {
      entry = fs.lstatSync(file, { throwIfNoEntry: false });
    } catch (inspectError) {
      noted(error, `Opening journal: ${file}`);
      throw chained(`Checking whether the journal is missing: ${file}`, inspectError);
    }
    if (entry) throw chained(`Opening journal: ${file}`, error);
    return null;
  }
}

function readJournal(file: string, previous?: JournalCursor): JournalRead {
  const fd = openJournalForRead(file);
  if (fd === null) {
    return { kind: 'missing' };
  }
  return withOpenFile(fd, file, () => {
    const cursor = journalStat(fd, file);
    const same = previous && sameJournalIdentity(cursor, previous);
    if (same && sameJournalMetadata(cursor, previous)) {
      return { kind: 'unchanged', cursor };
    }
    const offset = same && cursor.size > previous.size ? previous.size : 0;
    const bytes = Buffer.alloc(cursor.size - offset);
    let count: number;
    try {
      count = bytes.length ? fs.readSync(fd, bytes, 0, bytes.length, offset) : 0;
    } catch (error) {
      throw chained(`Reading journal: ${file}`, error);
    }
    const after = journalStat(fd, file);
    if (count !== bytes.length || !sameJournalMetadata(cursor, after)) {
      throw new Error(`The journal changed during its read: ${file}`);
    }
    return { kind: offset ? 'suffix' : 'whole', cursor, bytes };
  });
}

function inspectJournal(file: string): JournalCursor | null {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? cursorFromStat(stat) : null;
}

/** Verify only the new bytes, on the same descriptor used for the durable append. */
function observeAppend(fd: number, file: string, before: JournalCursor, text: string, observe: ObserveAppend) {
  try {
    const after = journalStat(fd, file);
    const written = Buffer.from(text);
    if (after.size !== before.size + written.length) return;
    const tail = Buffer.alloc(written.length);
    if (fs.readSync(fd, tail, 0, tail.length, before.size) !== tail.length || !tail.equals(written)) return;
    if (sameJournalMetadata(after, journalStat(fd, file))) observe(before, after);
  } catch (error) {
    // Receipt verification cannot turn a durable append into a refused write.
    noted(error, `Checking appended journal bytes: ${file}`);
  }
}

function syncJournal(file: string, cursor: JournalCursor): void {
  const fd = fs.openSync(file, 'r+');
  withOpenFile(fd, file, () => {
    const current = journalStat(fd, file);
    if (!sameJournalFileFields(current, cursor) || !sameJournalMetadata(current, cursor)) {
      throw new Error(`The journal changed before its sync: ${file}`);
    }
    fs.fsyncSync(fd);
  });
}

export function nodeFolder(
  dir: string, waits: readonly number[] = control.timings.busyFileWaits, access: FolderAccess = 'private',
): NodeFolder {
  if (access === 'private') makePrivateFolder(dir);
  else fs.mkdirSync(dir, { recursive: true });
  return openNodeFolder(dir, waits, access);
}

/**
 * The same disk folder operations without creating a directory during an optional read.
 * Like writes, reads wait for momentary sync-client or virus-scanner locks (#424).
 */
export function openNodeFolder(
  dir: string, waits: readonly number[] = control.timings.busyFileWaits, access: FolderAccess = 'private',
): NodeFolder {
  const mode = access === 'private' ? PRIVATE_FILE_MODE : undefined;
  const { budget, whenFree } = folderRetry(waits);
  const at = insideFolder(dir);
  const stageAndPlace = folderStaging(at, mode, budget, whenFree);
  const readWhenFree = <T,>(name: string, read: (file: string) => T): T | null =>
    whenFree(name, budget(name), () => readIfPresent(at(name), read));
  return {
    readJournalBytes: (name, cursor) =>
      whenFree(name, budget(name), () => readJournal(at(name), cursor)),
    writeJournalBytes: (name, bytes) => stageAndPlace(name, bytes),
    syncJournalFile: (name, cursor) => whenFree(name, budget(name), () => syncJournal(at(name), cursor)),
    ...publishedOperations(dir, access, mode, stageAndPlace, readWhenFree),
    pathOf: (name) => at(name),
    publishExclusive: (name, text) => {
      stageAndPlace(name, text, fs.linkSync);
      syncFolder(dir);
    },
    modifiedAt: (name) => fs.statSync(at(name)).mtimeMs,
    createExclusive: (name) => fs.writeFileSync(at(name), '', { flag: 'wx', mode }),
    remove: (name, retryBusy = false) => {
      const remove = () => fs.rmSync(at(name), { force: true });
      if (retryBusy) whenFree(name, budget(name), remove);
      else remove();
    },
    move: (from, to) => whenFree(from, budget(from), () => fs.renameSync(at(from), at(to))),
    placeWithoutReplacing: (from, to) =>
      whenFree(to, budget(to), () => placeWithoutReplacing(at(from), at(to), mode, { independent: true })),
    list: () => fs.readdirSync(dir),
    size: (name) => {
      try {
        return fs.statSync(at(name)).size;
      } catch (error) {
        notedUnless(error, 'measuring a file', 'ENOENT');
        return -1;
      }
    },
    read: (name) => readWhenFree(name, (file) => fs.readFileSync(file, 'utf8')),
    readBytes: (name) => readWhenFree(name, (file) => fs.readFileSync(file)),
    hasTornTail: (name) => readWhenFree(name, hasTornTail) ?? false,
    truncate: (name, size) => whenFree(name, budget(name), () => truncateFile(at(name), size, mode)),
    // Retry only opening. The caller handles an append that may have written part of the line.
    journalCursor: (name) => whenFree(name, budget(name), () => inspectJournal(at(name))),
    append: (name, text, observe, options) => {
      const file = at(name);
      const fd = whenFree(name, budget(name), () => fs.openSync(file, observe ? 'a+' : 'a', mode));
      withOpenFile(fd, file, () => {
        const before = observe ? journalStat(fd, file) : undefined;
        if (!observe) regularFileStat(fd, file);
        writeAll(fd, text);
        if (options?.flush !== false) fs.fsyncSync(fd);
        if (before && observe) observeAppend(fd, file, before, text, observe);
      });
    },
    // Write beside the file, flush, then move over it. A crash leaves the old file or the new one, never half.
    // Without the flush, Windows may put the move on disk before the new text.
    write: (name, text) => stageAndPlace(name, text),
  };
}
