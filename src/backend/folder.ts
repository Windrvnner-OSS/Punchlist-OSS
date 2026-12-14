import type { JournalCursor, ObserveAppend } from './journalFolder';

export interface AppendOptions {
  /** Appends flush to disk by default. */
  flush?: boolean;
}

/** A folder on disk. Size is in bytes and is -1 when absent. A full disk throws ENOSPC. */
export interface Folder {
  list(): string[];
  /** Resolve a file name for messages when the folder is backed by disk. */
  pathOf?(name: string): string;
  size(name: string): number;
  modifiedAt?(name: string): number;
  read(name: string): string | null;
  /** A receipt is optional and tied to the open file, not to a later lookup of the path. */
  append(name: string, text: string, observe?: ObserveAppend, options?: AppendOptions): void;
  journalCursor?(name: string): JournalCursor | null;
  write(name: string, text: string): void;
  /** The file's bytes as they are on disk, or null when absent. A folder that holds only text may leave this out. */
  readBytes?(name: string): Uint8Array | null;
  /** True only when a nonempty file ends without a newline. */
  hasTornTail?(name: string): boolean;
  /** Cut the file to `size` bytes, every earlier byte kept. A folder that holds only text may leave this out. */
  truncate?(name: string, size: number): void;
  move?(from: string, to: string): void;
  /** Place an independent copy at an unused name, leaving the source in place. */
  placeWithoutReplacing?(from: string, to: string): void;
  remove?(name: string): void;
}

/** A folder that can publish a lock claim atomically. */
export interface LockableFolder extends Folder {
  createExclusive(name: string): void;
  remove(name: string, retryBusy?: boolean): void;
}
