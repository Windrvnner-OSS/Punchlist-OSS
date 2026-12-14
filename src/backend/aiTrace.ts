import { type Result, settled } from '../domain/result';
import type { AiService } from '../ports';
import type { AiRuns } from '../ports/aiRuns';
import type { CallFilter } from '../ports/calls';
import { checkBatch, type BatchResult } from './agentCheck';
import type { AiOptions } from './ai';
import { keepFailure } from './aiFailure';
import { askInOrder } from './askInOrder';
import { callLog } from './callLog';
import { tracedCommand, traceFailures, traceModelCall, withCallRun, withCallSubject } from './callTrace';
import { checklistRun } from './checklistRunState';
import { withFenceCodes } from './fenceCodes';
import { jobsFor, outsideModelJob } from './jobRunner';
import type { ModelGate } from './modelGate';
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
    addresses: tracedCommand('addresses', service.addresses!),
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
