import { type Result, settled } from '../domain/result';
import type { AiService } from '../ports';
import type { AiRuns } from '../ports/aiRuns';
import type { CallFilter } from '../ports/calls';
import { checkBatch, type BatchResult } from './agentCheck';
import type { AiOptions } from './ai';
import { keepFailure, rejectedReply } from './aiFailure';
import { askInOrder } from './askInOrder';
import { callLog } from './callLog';
import {
  captureCallRejection, reviewedCall, tracedCommand, traceFailures, traceModelCall, withCallRun, withCallSubject,
} from './callTrace';
import { checklistRun } from './checklistRunState';
import { withFenceCodes } from './fenceCodes';
import { jobsFor, outsideModelJob } from './jobRunner';
import type { ModelGate } from './modelGate';
import { rangeOnly } from './rangeRequests';
import { withHostStop, withoutSignInRequest } from './signInToken';
import { usageRecorder, usageWhenOn } from './usageRecorder';

export const dealOf = (input: unknown) =>
  typeof input === 'string' ? input : (input as { dealId?: string } | null | undefined)?.dealId;

export function aiRunLogs(options: Pick<AiOptions, 'local' | 'usage'>, clock: () => string) {
  const { local, usage } = options;
  const costs = usageRecorder({ local, usage: usage && usageWhenOn(usage), clock });
  const calls = local ? callLog(local) : undefined;

  function logged<T>(run: string, dealId: string | undefined, go: () => Promise<T>, item = dealId ?? null) {
    const interactive = run !== 'describe' && run !== 'reports';
    return withFenceCodes(() => costs.logged(run, dealId, () => withCallRun(run, go, item, interactive)));
  }

  function asRun<A, R>(run: string, go: (input: A) => Promise<Result<R>>, subject?: (input: A) => string) {
    return (input: A) => settled(() => logged(run, dealOf(input), () => go(input), subject?.(input)));
  }

  function runPorts(gate?: ModelGate): AiRuns {
    return {
      usageLog: costs.read,
      jobs: jobsFor(gate),
      async callLog(filter?: CallFilter) {
        return calls?.read(filter) ?? [];
      },
    };
  }

  return { costs, logged, asRun, runPorts };
}

/** Keep rejected replies on the call row and carry the original failure into the failure log. */
export function aiFailures(options: Pick<AiOptions, 'failures'>, clock: () => string) {
  return traceFailures((what, id, error) => keepFailure(options.failures, what, id, error, clock()));
}

/** Background descriptions start with their own admission and stop context. */
export function outsideCheckJob<T>(stop: AbortSignal | undefined, go: () => T): T {
  return outsideModelJob(() => checklistRun.exit(() => withoutSignInRequest(() => withHostStop(stop, go))));
}

/** Associate each check call with the checklist items its job was assigned. */
export function traceCheckItems<P extends readonly { id: string }[], A extends unknown[], R>(
  go: (items: P, ...args: A) => R,
) {
  return (items: P, ...args: A) => withCallSubject(items.map(({ id }) => id), 'check', () => go(items, ...args));
}

/** Complete calls can use a separate reply kind when recording their retries. */
export function traceCompletion<A extends { kind: string }, R>(
  go: (input: A, keys?: string[], replyKind?: string) => Promise<R>,
) {
  return async (input: A, keys?: string[], replyKind = input.kind) =>
    traceModelCall(replyKind, () => go(input, keys, replyKind));
}

type AsRun = ReturnType<typeof aiRunLogs>['asRun'];

export function tracedAiEntries(service: Omit<AiService, keyof AiRuns>, asRun: AsRun) {
  return {
    // These commands ask models without writing separate run totals to the usage log.
    addresses: tracedCommand('addresses', reviewedCall(service.addresses!)),
    askedAlready: tracedCommand('askedAlready', service.askedAlready!),
    suggestQuestion: tracedCommand('suggestQuestion', service.suggestQuestion!),
    reword: tracedCommand('reword', service.reword!),
    matchWorkstreams: tracedCommand('matchWorkstreams', service.matchWorkstreams!),
    readList: tracedCommand('readList', service.readList!),
    phrase: tracedCommand('phrase', service.phrase!),
    sameMeaning: tracedCommand('sameMeaning', service.sameMeaning!),
    answer: asRun('answer', service.answer),
    draft: asRun('draft', service.draft, ({ questionId }) => questionId),
    reassess: asRun('reassess', service.reassess, ({ findingId }) => findingId),
    dealBrief: asRun('dealBrief', service.dealBrief),
    memo: asRun('memo', service.memo!),
    layout: asRun('layout', service.layout!),
    issuesList: asRun('issuesList', service.issuesList!, ({ doc }) => doc.docId),
  };
}

/** Attribute each ordered checklist job to its batch of items. */
export function askCheckBatches<P extends Parameters<typeof checkBatch>[1]>(
  parts: readonly P[],
  run: Parameters<typeof checkBatch>[0],
  place: (part: P, result: Map<string, BatchResult>) => Promise<void>,
  gate?: ModelGate,
): Promise<void> {
  return askInOrder(parts, traceCheckItems((part: P) => checkBatch(run, part)), place, gate);
}

/** Retain original text for readers that validate a parsed reply after the JSON reader returns. */
export const replyOriginal = Symbol('model reply as received');
export type OriginalReply = { model: string; raw: string };

export function trackOriginalReply<T>({ kind, model }: { kind: string; model: string }, reply: T, raw: string): T {
  if (kind === 'check' || kind === 'glance') return trackChecklistReply(reply, model, raw);
  if (!reply || typeof reply !== 'object') return reply;
  // A range-only description follow-up carries forward the previous summary and its original reply.
  if (kind === 'describe' && rangeOnly(reply as Record<string, unknown>)) return reply;
  const tracksOriginal = kind === 'describe' || kind === 'memoRisk' || kind === 'memoSummary' || kind === 'memoRatings'
    || kind === 'memoGroups' || kind === 'addresses';
  return tracksOriginal
    ? { ...reply, [replyOriginal]: { model, raw } }
    : reply;
}

type ChecklistReplyDiagnostic = { model: string; reject: (error: unknown) => void };
const checklistReplyDiagnostic = Symbol('checklist reply diagnostic');
const checklistRows = new WeakMap<object, ChecklistReplyDiagnostic>();

/** Capture the checklist call before a send-back or another range can become the most recent reply. */
export function trackChecklistReply<T>(reply: T, model: string, raw: string | undefined): T {
  if (raw === undefined || !reply || typeof reply !== 'object') return reply;
  const reject = captureCallRejection(raw);
  return reject ? { ...reply, [checklistReplyDiagnostic]: { model, reject } } : reply;
}

/** A held correction can refer to a row from any range of the original reply. */
export function traceChecklistReplyRows(reply: object, rows: Record<string, unknown>[]): void {
  const detail = (reply as { [checklistReplyDiagnostic]?: ChecklistReplyDiagnostic })[checklistReplyDiagnostic];
  if (!detail) return;
  for (const row of rows) {
    if (row && typeof row === 'object' && !checklistRows.has(row)) checklistRows.set(row, detail);
  }
}

export function keepHeldChecklistReply(
  options: Pick<AiOptions, 'failures'>, clock: () => string, dealId: string, model: string,
  { said, why }: { why: string; said?: unknown },
): void {
  const original = said && typeof said === 'object' ? checklistRows.get(said) : undefined;
  const error = rejectedReply(original?.model ?? model, JSON.stringify(said), true, why);
  original?.reject(error);
  keepFailure(options.failures, 'rejected checklist reply', dealId, error, clock());
}
