import type { Result } from '../domain/result';

export interface FileSystem {
  /** native folder picker when the shell has one; null means use the browser input */
  pickFolders: null | (() => Promise<Result<string[]>>);
  pathFor: null | ((file: File) => string);
  /** Read an import from a local path and return its filename and original bytes. */
  readPath?(path: string): Promise<Result<{ name: string; bytes: Uint8Array }>>;
  /** Whether a file can be written at `path`; `stamp` names the file now there ('' for none), for `writePath`. */
  checkPath?(path: string, options: { replace: boolean }): Promise<Result<{ stamp: string }>>;
  /** Write `bytes` at `path`; with `stamp`, a file that changed since `checkPath` is not replaced. */
  writePath?(
    path: string, bytes: Uint8Array, options: { replace: boolean; stamp?: string },
  ): Promise<Result<{ path: string }>>;
}
