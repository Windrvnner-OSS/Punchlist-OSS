import type { Result } from '../domain/result';

/** LocalStore key for typed draft maps. A null value clears the saved drafts. */
export const KEPT_TEXT_KEY = 'kept-drafts';

/** Preferences, drafts, and other per-user, per-machine data outside the record repository. */
export interface LocalStore {
  read(key: string): unknown | null;
  write(key: string, value: unknown): Result<void>;
  /** Apply a pure change to the latest value when the client holds a snapshot. */
  update?<T>(key: string, change: (value: unknown) => T): Result<T>;
  /** called when another window of the same person changed a key; returns a function that stops listening */
  watch?(onChange: (key: string) => void): () => void;
}

/** One named part of an import, such as its file, model reading, choices or check marks. */
export interface KeptImportPart { key: string; part: string; value: unknown }
export type KeptImportChange = KeptImportPart | { key: string; drop: true };
export type KeptImportRead = KeptImportPart[] | 'memory' | 'unavailable';

/** Per-machine storage for import drafts. A write commits all its parts together in call order. */
export interface KeptImports {
  /** Memory fallback permits submission only when there is no store. An unavailable store cannot checkpoint. */
  read(onLateOpen: () => void): Promise<KeptImportRead>;
  /** Replace is used when a blocked connection opens after the app has continued with its own snapshot. */
  write(changes: readonly KeptImportChange[], replace?: boolean): boolean | Promise<boolean>;
}
