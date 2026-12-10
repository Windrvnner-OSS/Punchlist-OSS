import { expected, keepKind } from './errors';
import type { MeaningIndexStatus } from './meaningSearch';

/**
 * The cause of a failure where the kind alone does not tell it and the words must not be read for it:
 * `diskFull` (no room to write), `changedElsewhere` (a field no longer holds the value its text was typed over),
 * `linkChanged` (a chosen link changed), `checklistUnread` (the checklist could not be read),
 * `signedOut` (nobody is signed in to the model service, so nothing that needs it can run),
 * `unavailable` (host access, compatibility, or startup prerequisites), `busy` (ownership is occupied),
 * `ambiguous` (more than one match).
 */
type Reason =
  | 'diskFull' | 'changedElsewhere' | 'linkChanged' | 'checklistUnread' | 'signedOut'
  | 'unavailable' | 'busy' | 'ambiguous';

export interface StaleValues {
  recordId: string;
  intent: string;
  base: string;
  current: string;
}

/** The stored alternative as seen by a refusal guard (#1739). */
interface ConflictAlternative {
  id: string;
  by: string;
  from: string;
  at: string;
  data: unknown;
  here?: boolean;
  deleted?: boolean;
  held?: unknown;
  drafts?: string[];
}

export interface VersionConflict {
  recordId: string;
  versions: ConflictAlternative[];
}

/** A typed outcome. Ports and commands return these instead of throwing. */
export type Failure =
  | {
    kind: 'invalid'; message: string; fields?: Record<string, string>; reason?: 'malformedKey' | 'canceled';
    cause?: string;
  }
  | {
    kind: 'conflict'; message: string; recordId?: string; expected?: number; actual?: number; reason?: Reason;
    stale?: StaleValues; versionConflict?: VersionConflict;
    /** The current record read by a queued confirmation guard (#1739). */
    current?: unknown;
  }
  | { kind: 'notFound'; message: string; recordId?: string; reason?: 'memoryTopic' }
  // a business rule said no; `versions`: it is because a choice between versions is open
  | {
    kind: 'rejected'; message: string; versions?: true; reason?: Reason | 'quota'; cause?: string;
    stale?: StaleValues; versionConflict?: VersionConflict;
    matches?: { id: string; name: string }[];
  }
  | { kind: 'storageFull'; message: string }
  // `stopped`: the connector or wait that saw its request's stop marked the call as the stop's cut (#2009)
  | {
      kind: 'unreachable';
      message: string;
      reason?: 'keyUnchecked' | 'stopped' | 'quota' | 'punchlistFolder';
      cause?: string;
    }
  // The service failed for this call. Meaning ranks can report the coverage they reached.
  | {
    // `stopped`: the request's stop ended the work, so it did not fail (#2009)
    kind: 'failed'; message: string; reason?: Reason | 'keyDisabled' | 'stopped'; meaningIndex?: MeaningIndexStatus;
    /** what the service itself said, kept beside the short message */
    cause?: string;
  };

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(error: Failure): Result<T> => ({ ok: false, error });
export const unavailable = (message: string) => ({
  ok: false, error: { kind: 'rejected', reason: 'unavailable', message },
} as const);
export const invalid = (message: string, fields?: Record<string, string>): Failure => ({ kind: 'invalid', message, fields });
export const rejected = (message: string): Failure => ({ kind: 'rejected', message });
/** a write refused for versions nobody has chosen between: typed, so a caller never reads the words */
export const versionsOpen = (message: string, versionConflict: VersionConflict): Failure => ({
  kind: 'rejected', message, versions: true, versionConflict,
});
/** a refusal because nobody is signed in: typed, so a caller signs in and repeats without reading the words */
export const signedOut = (message: string): Failure => ({ kind: 'rejected', message, reason: 'signedOut' });
export const notFound = (message: string, recordId?: string): Failure => ({ kind: 'notFound', message, recordId });

/** A failure's words with what the service itself said beside them (Decision: No error is thrown away). */
export const failureText = (error: { message: string; cause?: string }) =>
  (error.cause ? `${error.message} (${error.cause})` : error.message);

/** an object's fields as JSON, or undefined when it has none to show */
function jsonOf(value: object): string | undefined {
  try {
    const json = JSON.stringify(value);
    return json === '{}' ? undefined : json;
  } catch (error) {
    // a value that cannot be written as JSON (a cycle, a BigInt) throws a TypeError, and is named by its type instead
    expected(error, TypeError);
    return undefined;
  }
}

export const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === 'string') return message;
  // a plain object (a driver's error record) is shown by its fields, never as "[object Object]"
  const fields = typeof error === 'object' && error !== null ? jsonOf(error) : undefined;
  if (fields !== undefined) return fields;
  // a value with no text form (for example, one with no prototype) is still named, never lost
  try { return String(error); } catch (formatting) {
    // the failure of the formatting itself is named once more, never formatted again, so this cannot recurse
    const why = formatting instanceof Error ? formatting.message : Object.prototype.toString.call(formatting);
    return `${Object.prototype.toString.call(error)} (it could not be turned into text: ${why})`;
  }
};

function taggedErrorText(error: unknown, text: string): string {
  const tagged = error as { provider?: string; model?: string } | null;
  return tagged?.provider ? `${tagged.provider} (${tagged.model}): ${text}` : text;
}

/** Keep every cause and every member of a compound failure (Decision: No error is thrown away). */
export function errorChainText(error: unknown): string {
  const words: string[] = [];
  const seen = new Set<unknown>();
  const remaining = [error];
  let lastRaw: string | undefined;
  while (remaining.length) {
    const current = remaining.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    const raw = errorText(current);
    const text = taggedErrorText(current, raw);
    // Tagging wrappers can repeat their cause's wording. Skip the duplicate, but never a different tag.
    if (text !== words.at(-1) && (raw !== lastRaw || raw !== text)) words.push(text);
    lastRaw = raw;
    if (current instanceof AggregateError) {
      for (const member of [...current.errors].reverse()) remaining.push(member);
    }
    const cause = (current as { cause?: unknown } | null)?.cause;
    if (cause !== undefined) remaining.push(cause);
  }
  return words.join(': ');
}

/** Keep a failed read on the exception path of a workflow that already handles throws. */
export function resultValue<T>(result: Result<T>): T {
  if (!result.ok) throw resultError(result.error);
  return result.value;
}

/** Rebuild a failure as an exception, preserving what the service said and the spend-cap marker (#450). */
export function resultError(error: Failure) {
  const cause = 'cause' in error ? error.cause : undefined;
  const thrown = new Error(error.message, cause ? { cause } : undefined);
  return keepKind(error, Object.assign(thrown, { code: error.kind }));
}

/** A thrown error as a failure of the kind the caller reports: what was being done, then the error's text (#1643). */
export const failedAs = (
  kind: 'failed' | 'invalid' | 'notFound' | 'rejected' | 'unreachable' | 'storageFull',
  what: string,
  error: unknown,
) =>
  fail({ kind, message: `${what}: ${errorChainText(error)}` });

/** A thrown error as a failed result that says what was being done, then the error's own text (#1643). */
export const failedWith = (what: string, error: unknown) => failedAs('failed', what, error);

/**
 * A service call that rejects instead of returning a failure is a failed result, so the caller's own failed path
 * clears the in-progress mark it set before the call (#1632).
 */
export async function settled<T>(
  call: () => Promise<Result<T>>,
  onThrow = (error: unknown): Result<T> => fail({ kind: 'failed', message: errorChainText(error) }),
): Promise<Result<T>> {
  try {
    return await call();
  } catch (error) {
    return onThrow(error);
  }
}
