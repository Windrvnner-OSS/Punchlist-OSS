/**
 * The cause of a failure where the kind alone does not tell it and the words must not be read for it:
 * `diskFull` (no room to write), `changedElsewhere` (a field no longer holds the value its text was typed over),
 * `linkChanged` (a chosen link changed).
 */
export type Reason = 'diskFull' | 'changedElsewhere' | 'linkChanged';

/** A typed outcome. Ports and commands return these instead of throwing. */
export type Failure =
  | { kind: 'invalid'; message: string; fields?: Record<string, string> }
  | { kind: 'conflict'; message: string; recordId?: string; expected?: number; actual?: number; reason?: Reason }
  | { kind: 'notFound'; message: string; recordId?: string }
  // a business rule said no; `versions`: it is because a choice between versions is open
  | { kind: 'rejected'; message: string; versions?: true; reason?: Reason }
  | { kind: 'storageFull'; message: string }
  | { kind: 'unreachable'; message: string }
  | { kind: 'failed'; message: string; reason?: Reason }; // service failed for this one call

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure };

/** What a thrown or rejected error shows: its own text can name a model provider or carry its reply (#1637). */
export const UNEXPECTED = 'Something went wrong. Try again.';
/**
 * A failed result for something thrown where a Result was expected: the fixed sentence `say`, never the exception's
 * words. What is thrown is logged. An error that carries its own `kind` is a failure of ours thrown on (a repository
 * refusal), so its words are kept.
 */
export function thrown(error: unknown, say = UNEXPECTED): { ok: false; error: Failure } {
  console.error('thrown', error);
  const ours = error instanceof Error && typeof (error as { kind?: unknown }).kind === 'string' && error.message;
  return { ok: false, error: { kind: 'failed', message: ours || say } };
}
export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(error: Failure): Result<T> => ({ ok: false, error });
export const invalid = (message: string, fields?: Record<string, string>): Failure => ({ kind: 'invalid', message, fields });
export const rejected = (message: string): Failure => ({ kind: 'rejected', message });
/** a write refused for versions nobody has chosen between: typed, so a caller never reads the words */
export const versionsOpen = (message: string): Failure => ({ kind: 'rejected', message, versions: true });
export const notFound = (message: string, recordId?: string): Failure => ({ kind: 'notFound', message, recordId });
