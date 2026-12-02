import type { Result } from '../domain/result';

/** A native save reports its path. A browser download only reports that it started. */
export type SavedFile = { path: string } | 'saved';
export type FileSave = SavedFile | 'canceled';

export interface FileSystem {
  /** native folder picker when the shell has one; null means use the browser input */
  pickFolders: null | (() => Promise<Result<string[]>>);
  pathFor: null | ((file: File) => string);
  /** Read an import from a local path and return its filename and original bytes. */
  readPath?(path: string): Promise<Result<{ name: string; bytes: Uint8Array }>>;
  /** hand a file to the person: a save dialog in the shell (which they may cancel), a download in the browser */
  save(name: string, bytes: Uint8Array, mime: string): Promise<Result<FileSave>>;
  /**
   * Optional: a save dialog offering one file as more than one kind (the deal memo: Word or PDF), opened before the
   * file is made, so canceling it costs nothing. `name` has no extension, and the first kind is the default. Gives the
   * kind picked and an id for `writePicked`, or null when canceled
   */
  pickSave?(name: string, kinds: { label: string; ext: string }[]): Promise<Result<{ id: string; ext: string } | null>>;
  /** Optional: write the file to the place picked with `pickSave` (once) */
  writePicked?(id: string, bytes: Uint8Array): Promise<Result<SavedFile>>;
  /** Optional: open a file written with `writePicked` in the app the PC opens its kind with */
  openPicked?(id: string): Promise<Result<'opened'>>;
}
