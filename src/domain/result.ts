import { expected } from './errors';
import { failureClassification, failureDetails, type FailureContext } from './failureDetails';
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
export type Failure = FailureContext & {
  /** What the service itself said, kept beside the short message. */
  cause?: string;
} & (
  | {
    kind: 'invalid'; message: string; fields?: Record<string, string>; reason?: 'malformedKey' | 'canceled';
  }
  | {
    kind: 'conflict'; message: string; expected?: number; actual?: number; reason?: Reason;
    stale?: StaleValues; versionConflict?: VersionConflict;
    /** The current record read by a queued confirmation guard (#1739). */
    current?: unknown;
  }
  | { kind: 'notFound'; message: string; reason?: 'memoryTopic' }
  // a business rule said no; `versions`: it is because a choice between versions is open
  | {
    kind: 'rejected'; message: string; versions?: true; reason?: Reason | 'quota';
    stale?: StaleValues; versionConflict?: VersionConflict;
    matches?: { id: string; name: string }[];
  }
  | { kind: 'storageFull'; message: string }
  // `stopped`: the connector or wait that saw its request's stop marked the call as the stop's cut (#2009)
  | {
    kind: 'unreachable'; message: string; reason?: 'keyUnchecked' | 'stopped' | 'quota' | 'punchlistFolder';
  }
  // The service failed for this call. Meaning ranks can report the coverage they reached.
  | {
    // `stopped`: the request's stop ended the work, so it did not fail (#2009)
    kind: 'failed'; message: string; reason?: Reason | 'keyDisabled' | 'stopped'; meaningIndex?: MeaningIndexStatus;
  });

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = <T = never>(error: Failure): Result<T> => ({ ok: false, error });
export const unavailable = (message: string) => ({
  ok: false, error: { kind: 'rejected', reason: 'unavailable', message },
} as const);
export const invalid = (message: string, fields?: Record<string, string>, context?: FailureContext): Failure => ({
  ...context, kind: 'invalid', message, fields,
});
export const rejected = (message: string, context?: FailureContext): Failure => ({
  ...context, kind: 'rejected', message,
});
/** a write refused for versions nobody has chosen between: typed, so a caller never reads the words */
export const versionsOpen = (message: string, versionConflict: VersionConflict): Failure => ({
  kind: 'rejected', message, versions: true, versionConflict,
});
/** a refusal because nobody is signed in: typed, so a caller signs in and repeats without reading the words */
export const signedOut = (message: string): Failure => ({ kind: 'rejected', message, reason: 'signedOut' });
export const notFound = (message: string, recordId?: string): Failure => ({ kind: 'notFound', message, recordId });

/** A failure's words and diagnostic fields, with what the service itself said beside them. */
export function failureText(error: { message: string; cause?: unknown }): string {
  const fields = failureDiagnosticLines(error);
  const message = withFields(error.message, fields);
  if (!error.cause) return message;
  const cause = withModel(error.cause, formatErrorChain(error.cause, new Set(fields)));
  return `${message} (${cause})`;
}

/**
 * Only active ancestors are cycles. A sibling can refer to the same object and still show its fields.
 */
function diagnosticReplacer() {
  const ancestors: object[] = [];
  return function (this: object, _key: string, entry: unknown): unknown {
    if (typeof entry === 'bigint') return entry.toString();
    if (typeof entry !== 'object' || entry === null) return entry;
    while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
    if (ancestors.includes(entry)) return '[Circular]';
    ancestors.push(entry);
    return entry;
  };
}

/** An object's fields as JSON, or undefined when it has none to show. */
function jsonOf(value: object, replacer?: ReturnType<typeof diagnosticReplacer>): string | undefined {
  try {
    const json = JSON.stringify(value, replacer);
    return json === '{}' ? undefined : json;
  } catch (error) {
    // Retry cycles and bigints with a diagnostic replacer. Keep the text fallback for other TypeErrors.
    expected(error, TypeError);
    return replacer ? undefined : jsonOf(value, diagnosticReplacer());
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

function* errorChain(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  const pending = [error];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (seen.has(entry)) continue;
    seen.add(entry);
    yield entry;
    if (entry instanceof AggregateError) {
      for (let index = entry.errors.length - 1; index >= 0; index--) pending.push(entry.errors[index]);
    }
    const cause = (entry as { cause?: unknown } | null)?.cause;
    if (cause !== undefined) pending.push(cause);
  }
}

function modelTag(error: unknown): string | undefined {
  const tagged = error as { provider?: unknown; model?: unknown } | null;
  const provider = typeof tagged?.provider === 'string' ? tagged.provider : undefined;
  const model = typeof tagged?.model === 'string' ? tagged.model : undefined;
  return provider !== undefined && model !== undefined ? `${provider} (${model})` : provider ?? model;
}

/** Keep record bodies on the typed failure. Text identifies the records and alternatives. */
export function failureDiagnosticLines(error: unknown): string[] {
  const {
    stale, versionConflict, matches, fields, refusalReason, current, stopCut: _stopCut, meaningIndex, ...identity
  } = failureDetails(error);
  const pairs = Object.entries(identity).map(([name, value]) => `${name}: ${value}`);
  const guarded = current as { id?: unknown; rev?: unknown } | null | undefined;
  if (typeof guarded?.id === 'string') pairs.push(`current.recordId: ${guarded.id}`);
  if (typeof guarded?.rev === 'number') pairs.push(`current.rev: ${guarded.rev}`);
  if (stale) pairs.push(`stale.recordId: ${stale.recordId}`, `intent: ${stale.intent}`);
  if (versionConflict) {
    pairs.push(`versionConflict.recordId: ${versionConflict.recordId}`);
    for (const { id, by, from, at, drafts } of versionConflict.versions) {
      pairs.push(`versionId: ${id} (by: ${by}, from: ${from}, at: ${at})`);
      if (drafts?.length) pairs.push(`draftIds: ${drafts.join(', ')}`);
    }
  }
  for (const { id, name } of matches ?? []) pairs.push(`match: ${id} (name: ${name})`);
  // Credential-aware callers redact these values at the source, before they become diagnostics.
  for (const [name, value] of Object.entries(fields ?? {})) pairs.push(`fields.${name}: ${value}`);
  for (const [name, value] of Object.entries(meaningIndex ?? {})) pairs.push(`meaningIndex.${name}: ${value}`);
  if (refusalReason) pairs.push(`refusalReason: ${refusalReason.trim()}`);
  return pairs;
}

function withFields(text: string, fields: string[]): string {
  return fields.length === 0 ? text : `${text} [${fields.join('; ')}]`;
}

function formatErrorChain(error: unknown, seenFields = new Set<string>()): string {
  const words: string[] = [];
  let previous: string | undefined;
  for (const entry of errorChain(error)) {
    const fields = failureDiagnosticLines(entry);
    const message = errorText(entry);
    const text = withFields(message, fields);
    const fresh = fields.filter((field) => !seenFields.has(field));
    if (text !== previous) words.push(withFields(message, fresh));
    for (const field of fields) seenFields.add(field);
    previous = text;
  }
  return words.join(': ');
}

/** An error's words, then the words of each error it names as its cause (Decision: No error is thrown away). */
export function errorChainText(error: unknown): string {
  return formatErrorChain(error);
}

function withModel(error: unknown, text: string): string {
  for (const entry of errorChain(error)) {
    const tag = modelTag(entry);
    if (tag !== undefined) return `${tag}: ${text}`;
  }
  return text;
}

/** What the service said, prefixed with the provider and/or model id from the first tagged error. */
export function errorChainTextWithModel(error: unknown): string {
  return withModel(error, errorChainText(error));
}

/** A compact cause that keeps the retry reason separate from generic refusal prose. */
export function errorCauseWithModel(error: unknown): string {
  const { refusalReason } = failureDetails(error);
  const covered = refusalReason ? [`refusalReason: ${refusalReason.trim()}`] : [];
  return withModel(error, formatErrorChain(error, new Set(covered)));
}

/** Prose for a cause when the enclosing failure already carries the structured diagnostics. */
export function serviceWords(error: unknown): string {
  return withModel(error, formatErrorChain(error, new Set(failureDiagnosticLines(error))));
}

/** Convert a throw without losing its diagnostics, optionally keeping the caller's short message. */
export function failureFrom(error: unknown, message?: string): Extract<Failure, { kind: 'failed' }> {
  const words = serviceWords(error);
  const { reason } = failureClassification(error);
  return {
    ...failureDetails(error), kind: 'failed', message: message ?? words,
    ...(message !== undefined && message !== words ? { cause: words } : {}),
    ...(reason === 'stopped' ? { reason } : {}),
  };
}

/** Keep a failed read on the exception path of a workflow that already handles throws. */
export function resultValue<T>(result: Result<T>): T {
  if (!result.ok) throw resultError(result.error);
  return result.value;
}

/** Rebuild a failure as an exception, preserving what the service said and the spend-cap marker (#450). */
export function resultError(error: Failure) {
  const { cause } = error;
  return Object.assign(new Error(error.message, cause === undefined ? undefined : { cause }), failureDetails(error), {
    ...failureClassification(error),
    kind: error.kind,
    code: error.kind,
  });
}

/** A thrown error as a failure of the kind the caller reports: what was being done, then the error's text (#1643). */
export const failedAs = (
  kind: 'failed' | 'invalid' | 'notFound' | 'rejected' | 'unreachable' | 'storageFull',
  what: string,
  error: unknown,
  context?: FailureContext,
) => {
  const fields = {
    ...failureDetails(error), ...context, message: `${what}: ${serviceWords(error)}`,
  };
  const { reason } = failureClassification(error);
  if (reason === 'quota' && (kind === 'unreachable' || kind === 'rejected')) return fail({ ...fields, kind, reason });
  if (reason === 'stopped' && (kind === 'unreachable' || kind === 'failed')) return fail({ ...fields, kind, reason });
  return fail({ ...fields, kind });
};

/** A thrown error as a failed result that says what was being done, then the error's own text (#1643). */
export const failedWith = (what: string, error: unknown, context?: FailureContext) =>
  failedAs('failed', what, error, context);

/**
 * A service call that rejects instead of returning a failure is a failed result, so the caller's own failed path
 * clears the in-progress mark it set before the call (#1632).
 */
export async function settled<T>(
  call: () => Promise<Result<T>>,
  onThrow = (error: unknown): Result<T> => fail(failureFrom(error)),
): Promise<Result<T>> {
  try {
    return await call();
  } catch (error) {
    return onThrow(error);
  }
}
