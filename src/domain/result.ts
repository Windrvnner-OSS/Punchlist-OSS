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
    kind: 'rejected'; message: string; versions?: true; reason?: Reason | 'quota' | 'notInPreview'; cause?: string;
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
export const invalid = (message: string, fields?: Record<string, string>): Failure => ({
  kind: 'invalid', message, fields,
});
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

/** Project the wire fields without folding the cause into the headline. */
export function failureParts(error: Failure): { message: string; cause?: string } {
  const cause = 'cause' in error ? error.cause : undefined;
  return { message: error.message, ...(cause === undefined ? {} : { cause }) };
}

/**
 * #2039: A refused reply's `reason` (on an Error, or beside its `reply`) may quote refused IDs, so it stays out of the
 * text. A plain driver record's `reason` is error text and stays in.
 */
function omitDiagnosticField(root: object, owner: object, key: string, entry: unknown): boolean {
  if (key === 'reason') return owner instanceof Error || typeof (owner as { reply?: unknown }).reply === 'string';
  if (key === 'cause') return owner === root;
  if (key !== 'reply' && key !== 'stack') return false;
  return owner instanceof Error || typeof entry === 'string';
}

/** Only active ancestors are cycles; a sibling can refer to the same object and still show its fields. */
function diagnosticObject(ancestors: object[], owner: object, entry: object): object | string {
  while (ancestors.length > 0 && ancestors.at(-1) !== owner) ancestors.pop();
  if (ancestors.includes(entry)) return '[Circular]';
  ancestors.push(entry);
  return entry;
}

function diagnosticReplacer(root: object) {
  const ancestors: object[] = [];
  return function (this: object, key: string, entry: unknown): unknown {
    if (omitDiagnosticField(root, this, key, entry)) return undefined;
    if (typeof entry === 'bigint') return entry.toString();
    if (typeof entry !== 'object' || entry === null) return entry;
    return diagnosticObject(ancestors, this, entry);
  };
}

/** An object's fields as JSON, or undefined when it has none to show. */
function jsonOf(value: object): string | undefined {
  try {
    const json = JSON.stringify(value, diagnosticReplacer(value));
    return json === '{}' ? undefined : json;
  } catch (error) {
    expected(error, TypeError);
    return undefined;
  }
}

const privateErrorText = new WeakMap<Error, string>();

/** Keep the original cause in memory, but display only the diagnostic safe to print. */
export function keepPrivateErrorText(error: Error, diagnostic: string): Error {
  privateErrorText.set(error, diagnostic);
  return error;
}

function nodeText(error: unknown): string {
  if (error instanceof Error) return privateErrorText.get(error) ?? error.message;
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
}

function modelTag(error: unknown): string | undefined {
  const tagged = error as { provider?: unknown; model?: unknown } | null;
  const provider = typeof tagged?.provider === 'string' ? tagged.provider : undefined;
  const model = typeof tagged?.model === 'string' ? tagged.model : undefined;
  return provider !== undefined && model !== undefined ? `${provider} (${model})` : provider ?? model;
}

function renderSpine(error: unknown, active: Set<unknown>) {
  const nodes = new Set<unknown>();
  const words: string[] = [];
  let tag: string | undefined;
  let node = error;
  do {
    nodes.add(node);
    const text = nodeText(node);
    if (text !== words.at(-1)) words.push(text);
    tag ??= modelTag(node);
    node = (node as { cause?: unknown } | null)?.cause;
  } while (node !== undefined && !active.has(node) && !nodes.has(node));
  const text = words.join(': ');
  return { text: tag === undefined ? text : `${tag}: ${text}`, nodes };
}

/** The cause below an aggregate is a sibling of its members, not their ancestor. */
function* aggregateMembers(nodes: Set<unknown>, active: Set<unknown>): Generator<unknown> {
  for (const node of nodes) {
    active.add(node);
    if (node instanceof AggregateError && Array.isArray(node.errors)) yield* node.errors;
  }
  for (const node of nodes) active.delete(node);
}

/** Render the first tag, the cause spine and each aggregate branch, without following cycles. */
export function errorText(error: unknown): string {
  const active = new Set<unknown>();
  const branches: string[] = [];
  const pending: Iterator<unknown>[] = [[error][Symbol.iterator]()];
  // Keep traversal off the call stack even when transport layers wrap many aggregates.
  while (pending.length > 0) {
    const member = pending.at(-1)!.next();
    if (member.done) {
      pending.pop();
      continue;
    }
    if (active.has(member.value)) continue;
    const { text, nodes } = renderSpine(member.value, active);
    branches.push(text);
    pending.push(aggregateMembers(nodes, active));
  }
  return branches.join(' | ');
}

/** Keep a failed read on the exception path of a workflow that already handles throws. */
export function resultValue<T>(result: Result<T>): T {
  if (!result.ok) throw resultError(result.error);
  return result.value;
}

/** Rebuild a failure as an exception, preserving what the service said and the spend-cap marker (#450). */
export function resultError(error: Failure) {
  const { message, cause } = failureParts(error);
  const thrown = new Error(message, cause === undefined ? undefined : { cause });
  return keepKind(error, Object.assign(thrown, { code: error.kind }));
}

/** A thrown error as a failure of the kind the caller reports: what was being done, then the error's text (#1643). */
export const failedAs = (
  kind: 'failed' | 'invalid' | 'notFound' | 'rejected' | 'unreachable' | 'storageFull',
  what: string,
  error: unknown,
) =>
  fail({ kind, message: `${what}: ${errorText(error)}` });

/** A thrown error as a failed result that says what was being done, then the error's own text (#1643). */
export const failedWith = (what: string, error: unknown) => failedAs('failed', what, error);

/**
 * A service call that rejects instead of returning a failure is a failed result, so the caller's own failed path
 * clears the in-progress mark it set before the call (#1632).
 */
export async function settled<T>(
  call: () => Promise<Result<T>>,
  onThrow = (error: unknown): Result<T> => fail({ kind: 'failed', message: errorText(error) }),
): Promise<Result<T>> {
  try {
    return await call();
  } catch (error) {
    return onThrow(error);
  }
}
