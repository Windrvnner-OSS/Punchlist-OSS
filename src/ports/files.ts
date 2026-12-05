import type { Result } from '../domain/result';

export interface FileSystem {
  /** native folder picker when the shell has one; null means use the browser input */
  pickFolders: null | (() => Promise<Result<string[]>>);
  pathFor: null | ((file: File) => string);
  /** Read an import from a local path and return its filename and original bytes. */
  readPath?(path: string): Promise<Result<{ name: string; bytes: Uint8Array }>>;
  checkPath?(path: string, options: { replace: boolean }): Promise<Result<void>>;
  writePath?(path: string, bytes: Uint8Array, options: { replace: boolean }): Promise<Result<{ path: string }>>;
}
