import type { Operation } from '../domain/model';
import { ok, settled } from '../domain/result';
import type { Clock, Repository } from '../ports';
import type { Plan } from './command';
import { journalInput, journalTargets, writeDiscard } from './operationControls';

type UnchangedOperation = {
  command: string;
  input: unknown;
  opId: string;
  at: string;
  previousRev: number | null;
  retained?: Operation;
  windowId: string;
  idempotencyKey?: string;
};

// #1739: A no-op import's receipt lets the log resume without importing twice.
export function keepsUnchangedReceipt(command: string, idempotencyKey?: string) {
  return command === 'ImportQuestions' && idempotencyKey?.startsWith('qa-import:');
}

export async function settleUnchangedOperation(repo: Repository, facts: UnchangedOperation, clock: Clock) {
  const { command, input, opId, at, previousRev, retained, windowId, idempotencyKey } = facts;
  if (keepsUnchangedReceipt(command, idempotencyKey)) {
    const operation: Operation = {
      id: opId, command, input, targets: [], results: {},
      dealId: (input as { dealId?: string }).dealId, state: 'succeeded',
      startedAt: at, settledAt: at, window: windowId, idempotencyKey,
    };
    const saved = await settled(() => repo.transaction({
      writes: [{ kind: 'op', id: opId, data: operation, expectedRev: previousRev }],
    }));
    return saved.ok ? ok(operation) : saved;
  }
  // #1739: Settle the exact durable row that was admitted, even if the window never projected it.
  if (retained && previousRev !== null) return writeDiscard({ repo, clock }, retained, previousRev);
  return ok(undefined);
}

type PendingOperation = {
  command: string;
  input: unknown;
  opId: string;
  targets: string[];
  plan: Plan;
  opts: { retained?: Operation; hostedRequest?: unknown; idempotencyKey?: string };
  startedAt: string;
  windowId: string;
  revisionOf(id: string): number | undefined;
};

export function pendingJournal(facts: PendingOperation) {
  const { command, input, opId, targets, plan, opts, startedAt, windowId, revisionOf } = facts;
  const opTargets = journalTargets(plan, targets);
  const baseRevs: Record<string, number> = {};
  for (const id of opTargets) {
    const revision = revisionOf(id);
    if (revision !== undefined) baseRevs[id] = revision;
  }
  const operation: Operation = {
    id: opId, command,
    input: opts.retained ? opts.retained.input : journalInput(input, opts.hostedRequest, plan),
    targets: opTargets, baseRevs, dealId: plan.dealId,
    state: 'pending', window: windowId, startedAt, idempotencyKey: opts.idempotencyKey,
  };
  return { operation, baseRevs };
}
