/**
 * The cause of a failure where the kind alone does not tell it and the words must not be read for it:
 * `diskFull` (no room to write), `versions` (the record has versions nobody has chosen between),
 * `changedElsewhere` (a field no longer holds the value its text was typed over),
 * `linkChanged` (a chosen link changed).
 */
export type Reason = 'diskFull' | 'versions' | 'changedElsewhere' | 'linkChanged';

/** A typed outcome. Ports and commands return these instead of throwing. */
export type Failure =
  | { kind: 'invalid'; message: string; fields?: Record<string, string> }
  | { kind: 'conflict'; message: string; recordId?: string; expected?: number; actual?: number; reason?: Reason }
  | { kind: 'notFound'; message: string; recordId?: string }
  | { kind: 'rejected'; message: string; reason?: Reason } // a business rule said no
  | { kind: 'storageFull'; message: string }
  | { kind: 'unreachable'; message: string }
  | { kind: 'failed'; message: string; reason?: Reason }; // service failed for this one call

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(error: Failure): Result<T> => ({ ok: false, error });
export const invalid = (message: string, fields?: Record<string, string>): Failure => ({ kind: 'invalid', message, fields });
export const rejected = (message: string): Failure => ({ kind: 'rejected', message });
export const notFound = (message: string, recordId?: string): Failure => ({ kind: 'notFound', message, recordId });
