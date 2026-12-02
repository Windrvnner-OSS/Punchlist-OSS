/** A folder on disk. Size is in bytes and is -1 when absent. A full disk throws ENOSPC. */
export interface Folder {
  list(): string[];
  size(name: string): number;
  modifiedAt?(name: string): number;
  read(name: string): string | null;
  append(name: string, text: string): void;
  write(name: string, text: string): void;
  move?(from: string, to: string): void;
  remove?(name: string): void;
}
