import type { FileStat } from './statKey';

export type FileTail = { size: number; lineEnd: number };

/** A folder on disk. Size is in bytes and is -1 when absent. A full disk throws ENOSPC. */
export interface Folder {
  list(): string[];
  size(name: string): number;
  modifiedAt?(name: string): number;
  stat?(name: string): FileStat;
  read(name: string): string | null;
  append(name: string, text: string): void;
  write(name: string, text: string): void;
  /** The file's bytes as they are on disk, or null when absent. A folder that holds only text may leave this out. */
  readBytes?(name: string): Uint8Array | null;
  /** Byte offset after the last newline and the file size, or null when absent. */
  readTail?(name: string): FileTail | null;
  /** Cut the file to `size` bytes, every earlier byte kept. A folder that holds only text may leave this out. */
  truncate?(name: string, size: number): void;
  move?(from: string, to: string): void;
  remove?(name: string): void;
}

/** A folder that can publish a lock claim atomically. */
export interface LockableFolder extends Folder {
  createExclusive(name: string): void;
  remove(name: string, retryBusy?: boolean): void;
}
