import type { Result } from '../domain/result';

export type LocalEdit<T> = (value: unknown, retain?: (cause: Error) => void) => T;

/** Preferences, drafts, and other per-user, per-machine data outside the record repository. */
export interface LocalStore {
  read(key: string): unknown | null;
  /** The backing file for a key, when this store is backed by disk. */
  pathOf?(key: string): string;
  write(key: string, value: unknown): Result<void>;
  /** Apply a pure change to the latest value when the client holds a snapshot. */
  update?<T>(key: string, change: LocalEdit<T>): Result<T>;
  /** called when another Store of the same person changed a key; returns a function that stops listening */
  watch?(onChange: (key: string) => void): () => void;
}
