/** A folder on disk. Size is in bytes and is -1 when absent. A full disk throws ENOSPC. */
export interface Folder {
  list(): string[];
  size(name: string): number;
  modifiedAt?(name: string): number;
  read(name: string): string | null;
  /** Open the file as usual, but omit unchanged bytes from a previously opened version. */
  readChanged?(name: string, version?: string): { bytes: Buffer | null; version?: string } | undefined;
  writeBytes?(name: string, bytes: Uint8Array): void;
  /** Whether the file is absent, empty, or ends with a newline, without reading its earlier bytes. */
  hasCompleteTail?(name: string): boolean;
  append(name: string, text: string): void;
  write(name: string, text: string): void;
  /** The file's bytes as they are on disk, or null when absent. A folder that holds only text may leave this out. */
  readBytes?(name: string): Uint8Array | null;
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
