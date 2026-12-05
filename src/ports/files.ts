import type { Result } from '../domain/result';

export interface FileSystem {
  /** native folder picker when the shell has one; null means use the browser input */
  pickFolders: null | (() => Promise<Result<string[]>>);
  pathFor: null | ((file: File) => string);
  /** Read an import from a local path and return its filename and original bytes. */
  readPath?(path: string): Promise<Result<{ name: string; bytes: Uint8Array }>>;
  /** Whether a new file can be written at `path`: a full path in a writable folder with no file there. */
  checkPath?(path: string): Promise<Result<void>>;
  /** Create a file at `path`; an existing file is never replaced. */
  writePath?(path: string, bytes: Uint8Array): Promise<Result<{ path: string }>>;
}
