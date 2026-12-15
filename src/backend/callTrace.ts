import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { errorText } from '../domain/result';
import { fencedCommand } from './fenceCodes';
import { noted } from '../ports/errorNotes';
import type { CallEntry } from '../ports/calls';
import { inJobFiles } from './issuedFiles';

export interface CallContext {
  runId: string;
  step: string;
  item: CallEntry['item'];
  agent: string | null;
  attempt: number;
  rejected?: string;
}

type RunContext = Omit<CallContext, 'attempt'>;
type Save = (entry: CallEntry) => void;
type Reviewed = { entry: CallEntry; save: Save };
type ReviewScope = { pending?: Reviewed[]; parent?: ReviewScope };
interface CallError {
  code?: unknown;
  status?: unknown;
  name?: unknown;
  text?: unknown;
  reply?: unknown;
  reason?: unknown;
}
interface Trace {
  context: RunContext;
  entry?: CallEntry;
  save?: Save;
  began: number;
}

const priority = new AsyncLocalStorage<boolean>();
/** Carry job admission priority to transport admission. */
export const withCallPriority = <T>(interactive: boolean, go: () => T): T => priority.run(interactive, go);
const runs = new AsyncLocalStorage<RunContext>();
const logical = new AsyncLocalStorage<Trace>();
const transport = new AsyncLocalStorage<CallEntry>();
const reviews = new AsyncLocalStorage<ReviewScope>();
const returnedReplies = new WeakMap<CallEntry, string>();
const diagnostics = new WeakMap<CallEntry, Promise<void>[]>();

function trackDiagnostic(entry: CallEntry, diagnostic: Promise<void>): void {
  const pending = diagnostics.get(entry) ?? [];
  pending.push(diagnostic);
  diagnostics.set(entry, pending);
}

/** A deferred credential diagnostic must not hold up either a retry or a permit. */
export function trackTransportDiagnostic(diagnostic: Promise<void>): void {
  const entry = transport.getStore();
  const settled = diagnostic.catch((error) => noted(error, 'recording a model retry diagnostic'));
  if (entry) trackDiagnostic(entry, settled);
}

/** Establish the job's run and subject while preserving its queue priority. */
export function withCallRun<T>(
  step: string, go: () => T, item: CallContext['item'] = null, interactive = false,
): T {
  return priority.run(priority.getStore() ?? interactive, () =>
    runs.run({ runId: randomUUID(), step, item, agent: step }, () => inJobFiles(go)));
}

/** Assign the job's items and agent within the enclosing run. */
export function withCallSubject<T>(item: CallContext['item'], agent: string, go: () => T): T {
  const context = runs.getStore() ?? { runId: randomUUID(), step: agent, item: null, agent: null };
  return runs.run({ ...context, item, agent }, go);
}

/** Fence a command that uses the caller's job context, or starts its own when invoked directly. */
export function tracedCommand<A, R>(step: string, go: (input: A) => Promise<R>) {
  return fencedCommand((input: A) => runs.getStore() ? go(input) : withCallRun(step, () => go(input), null, true));
}

/** Add reply rejections to the call row before writing the same failure to the failure log. */
export function traceFailures(keep: (what: string, id: string, error: unknown) => void) {
  return (what: string, id: string, error: unknown): void => {
    const reply = (error as { reply?: unknown } | null)?.reply;
    if (typeof reply === 'string') recordCallRejection(error, reply);
    keep(what, id, error);
  };
}

/** Retain the job's step through transport attempts and use the call kind for standalone calls. */
export function traceModelCall<T>(kind: string, go: () => Promise<T>): Promise<T> {
  return withCall(runs.getStore() ?? { runId: randomUUID(), step: kind, item: null, agent: kind }, go);
}

/** Collect transport attempts for a typed conversation or other model operation. */
export function traceModelOperation<A extends { kind: string }, K, R>(go: (input: A, keys: K) => Promise<R>) {
  return (input: A, keys: K) => traceModelCall(input.kind, () => go(input, keys));
}

/** Read the job metadata from the logical call or the current run. */
export function callContext(operation: CallEntry['gen_ai.operation.name']): CallContext {
  const run = logical.getStore()?.context ?? runs.getStore();
  return {
    runId: run?.runId ?? randomUUID(), step: run?.step ?? operation, item: run?.item ?? null,
    agent: run?.agent ?? null, attempt: 1,
  };
}

/** Read the current queue priority, if one is established. */
export const interactiveCall = () => priority.getStore();

function pendingReview(): Reviewed[] | undefined {
  let scope = reviews.getStore();
  while (scope && !scope.pending) scope = scope.parent;
  return scope?.pending;
}

function publish(entry: CallEntry, save: Save): void {
  const pending = pendingReview();
  if (pending) {
    pending.push({ entry, save });
    return;
  }
  const outstanding = diagnostics.get(entry);
  if (outstanding) void Promise.all(outstanding).then(() => save(entry));
  else save(entry);
}

/** Keep the calls distinct while an agent's completed answer is still awaiting its caller's verdict. */
export async function withCallReview<T>(go: () => Promise<T>): Promise<T> {
  const scope: ReviewScope = { pending: [], parent: reviews.getStore() };
  try {
    return await reviews.run(scope, go);
  } finally {
    publishReview(scope);
  }
}

function publishReview(scope: ReviewScope): void {
  const pending = scope.pending ?? [];
  scope.pending = undefined;
  for (const { entry, save } of pending) publish(entry, save);
}

/** Collect one logical row and publish it after all attempts finish. */
export async function withCall<T>(context: RunContext, go: () => Promise<T>): Promise<T> {
  const trace: Trace = { context, began: performance.now() };
  try {
    return await logical.run(trace, go);
  } finally {
    if (trace.entry && trace.save) {
      trace.entry.durationMs = Math.max(0, performance.now() - trace.began - trace.entry.queueWaitMs);
      publish(trace.entry, trace.save);
    }
  }
}

function sum(first: number | null, second: number | null): number | null {
  return first === null && second === null ? null : (first ?? 0) + (second ?? 0);
}

/** Merge a connector invocation into its logical call, or publish a standalone row. */
export function recordCall(entry: CallEntry, save: Save): void {
  const trace = logical.getStore();
  if (!trace) {
    publish(entry, save);
    return;
  }
  const first = trace.entry;
  if (!first) {
    trace.entry = entry;
    trace.save = save;
    return;
  }
  first.queueWaitMs += entry.queueWaitMs;
  const outstanding = diagnostics.get(entry);
  if (outstanding) trackDiagnostic(first, Promise.all(outstanding).then(() => mergeAttempt(first, entry)));
  else mergeAttempt(first, entry);
}

function mergeAttempt(first: CallEntry, entry: CallEntry): void {
  first.attempt += entry.attempt;
  first['gen_ai.usage.input_tokens'] = sum(first['gen_ai.usage.input_tokens'], entry['gen_ai.usage.input_tokens']);
  first['gen_ai.usage.output_tokens'] = sum(first['gen_ai.usage.output_tokens'], entry['gen_ai.usage.output_tokens']);
  first['error.type'] = entry['error.type'] ?? first['error.type'];
  const reply = returnedReplies.get(entry);
  if (reply !== undefined) returnedReplies.set(first, reply);
  first.errors.push(...entry.errors);
  first.replies.push(...entry.replies);
}

/** Expose an invocation to connector-level retry diagnostics. */
export const withTransportTrace = <T>(entry: CallEntry, go: () => T): T => transport.run(entry, go);

/** Keep the provider error and any rejected reply on the row. */
export function recordCallError(entry: CallEntry, error: unknown, keepReply = true): void {
  const detail = error as CallError | null;
  entry['error.type'] = String(detail?.code ?? detail?.status ?? detail?.name ?? 'Error');
  entry.errors.push(errorText(error));
  if (typeof detail?.reason === 'string' && detail.reason !== entry.errors.at(-1)) {
    entry.errors.push(detail.reason);
  }
  const reply = detail?.reply ?? detail?.text;
  if (keepReply && typeof reply === 'string') entry.replies.push(reply);
}

/** Count and record a connector retry on the active invocation. */
export function recordTransportRetry(error: unknown): void {
  const entry = transport.getStore();
  if (!entry) return;
  entry.attempt++;
  recordCallError(entry, error);
}

/** Associate the returned text with its row for later validation. */
export function rememberCallReply(entry: CallEntry, result: unknown): void {
  const text = typeof result === 'string' ? result : (result as { text?: string } | null)?.text;
  if (text !== undefined) returnedReplies.set(entry, text);
}

function matchingReply(pending: Reviewed[] | undefined, reply: string): CallEntry | undefined {
  return pending?.filter(({ entry }) => returnedReplies.get(entry) === reply || entry.replies.includes(reply))
    .at(-1)?.entry;
}

function rejectOnRow(entry: CallEntry, error: unknown, reply: string, duringAttempts = false): void {
  recordCallError(entry, error, duringAttempts);
  if (entry.replies.at(-1) !== reply) entry.replies.push(reply);
}

/** Bind a later verdict to this reply while its row is still awaiting review. */
export function captureCallRejection(reply: string): ((error: unknown) => void) | undefined {
  const entry = pendingReview()?.at(-1)?.entry;
  return entry && ((error) => rejectOnRow(entry, error, reply));
}

/** Record an unusable reply discovered above the connector. */
export function recordCallRejection(error: unknown, reply: string): void {
  const pending = pendingReview();
  const active = logical.getStore()?.entry;
  const entry = active ?? matchingReply(pending, reply) ?? pending?.at(-1)?.entry;
  if (entry) rejectOnRow(entry, error, reply, !!active);
}

/** Publish attempts after the reader has accepted or rejected the reply. */
export function reviewedCall<A extends unknown[], R>(go: (...args: A) => Promise<R>) {
  return (...args: A) => withCallReview(() => go(...args));
}
