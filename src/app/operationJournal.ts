import type { Operation } from '../domain/model';
import { ok, settled } from '../domain/result';
import type { Clock, Loaded, Repository, Transaction } from '../ports';
import type { Command, Plan } from './command';
import { journalInput, journalTargets, readJournalOperation, writeDiscard } from './operationControls';
import type { operationFailureNotices } from './operationNotice';
import type { ExecuteOptions, Store } from './store';

/** Settled operations allowed beyond `limits.undoKept` before the older ones are pruned. */
export const JOURNAL_SLACK = 50;

/** Pending writes from a live Store keep their owner. Other pending writes are offered for retry. */
export function planBootJournal(operations: Loaded[], { parse, live, now }: {
  parse: (loaded: Loaded) => Operation | null;
  live: (op: Operation) => boolean;
  now: Clock['now'];
}) {
  const recovered: Record<string, Operation> = {};
  const fixes: Transaction['writes'] = [];
  const held: string[] = [];
  for (const loaded of operations) {
    const op = parse(loaded);
    if (!op) continue;
    if (op.state !== 'pending' || live(op)) {
      recovered[op.id] = op;
      if (op.state === 'pending') held.push(op.id);
    } else {
      const interrupted = { ...op, state: 'interrupted' as const, settledAt: now() };
      recovered[op.id] = interrupted;
      fixes.push({ kind: 'op', id: op.id, data: interrupted, expectedRev: loaded.rev });
    }
  }
  return { recovered, fixes, held };
}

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
  // #1739: Settle the exact durable row that was admitted, even if the Store never projected it.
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

function pendingJournal(facts: PendingOperation) {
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

// #1739: Only the pending write attempted by this Store can be recovered from its missing receipt.
export function pendingAfterLostReply(operation: Operation, attempted: Operation) {
  return operation.state === 'pending' && operation.id === attempted.id && operation.window === attempted.window
    && operation.startedAt === attempted.startedAt && operation.command === attempted.command;
}

type JournalRuntime = Pick<PendingOperation, 'windowId' | 'revisionOf'> & {
  onFailure: ReturnType<typeof operationFailureNotices>;
  project(opId: string, operation: Operation): void;
  recoverPending(operation: Operation, attempted: Operation): void;
};

// Save one operation before its records. Retry updates that same entry with its actual revision.
export function pendingJournalWriter(store: Store, runtime: JournalRuntime) {
  return async function journalPending<I, In>(
    command: Command<I, In>, input: I, opId: string, targets: string[], plan: Plan,
    opts: ExecuteOptions, startedAt: string, previousRev: number | null,
  ) {
    const { operation, baseRevs } = pendingJournal({
      ...runtime, command: command.name, input, opId, targets, plan, opts, startedAt,
    });
    const repo = store.services.repo;
    const result = await settled(() => repo.transaction({
      writes: [{ kind: 'op', id: opId, data: operation, expectedRev: previousRev }],
    }));
    if (!result.ok) {
      const read = await readJournalOperation(repo, opId);
      if (read.ok && read.value) runtime.recoverPending(read.value.operation, operation);
      runtime.onFailure(result.error, command, input, opId, opts, baseRevs, operation);
      return result;
    }
    runtime.project(opId, operation);
    return ok({ operation, baseRevs, pendingRev: result.value[opId] });
  };
}
