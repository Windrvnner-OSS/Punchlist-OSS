import type { Result } from '../domain/result';

/** Preferences, drafts, and other per-user, per-machine data outside the record repository. */
export interface LocalStore {
  read(key: string): unknown | null;
  write(key: string, value: unknown): Result<void>;
  /** Apply a pure change to the latest value when the client holds a snapshot. */
  update?<T>(key: string, change: (value: unknown) => T): Result<T>;
  /** called when another Store of the same person changed a key; returns a function that stops listening */
  watch?(onChange: (key: string) => void): () => void;
}
