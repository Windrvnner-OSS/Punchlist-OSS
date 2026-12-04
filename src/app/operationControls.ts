import { samePerson } from '../domain/names';
import { z } from 'zod';
import { OpId, Operation } from '../domain/model';
import { fail, notFound, ok, rejected, settled, type Result } from '../domain/result';
import type { Repository, Services } from '../ports';
import type { ConfirmationRegistry } from './actionConfirmation';
import { loadedDeal } from './actions/loadedDeal';
import type { Plan } from './command';
import { commandLabel } from './commandLabels';
import { planUndo, Undo } from './commands/undo';
import type { ActionOutcome } from './dispatchCatalog';
import type { Store } from './store';

export const DiscardOperation = {
  name: 'DiscardOperation',
  kind: 'action',
  description: 'Discard a failed or interrupted operation',
  confirms: true,
  input: z.strictObject({ opId: OpId.describe('The id of the operation to discard') }),
} as const;

export const Retry = {
  name: 'Retry',
  kind: 'action',
  description: 'Retry a failed or interrupted operation',
  confirms: false,
  input: z.strictObject({ opId: OpId.describe('The id of the operation to retry') }),
} as const;

export function retryConfirmationRefusal() {
  return rejected('This action needs a new confirmation');
}

export type JournalRecord = { operation: Operation; revision: number };

export async function readJournalOperation(
  repo: Repository, opId: string,
): Promise<Result<JournalRecord | null>> {
  const read = await settled(() => repo.get('op', opId));
  if (!read.ok) return read;
  if (!read.value) return ok(null);
  const parsed = Operation.safeParse(read.value.envelope.data);
  return parsed.success && parsed.data.id === opId ? ok({ operation: parsed.data, revision: read.value.rev })
    : fail(rejected('The saved action could not be read'));
}

// #1739: This predicate is shared with the window's interruption projection.
type Interruption = Operation & { state: 'interrupted' | 'failed' };

export function isInterrupted(operation: Operation | undefined): operation is Interruption {
  return operation?.state === 'interrupted' || operation?.state === 'failed';
}

export function pendingInLiveWindow(operation: Operation, windowId: string, isLive: (op: Operation) => boolean) {
  return operation.state === 'pending' && operation.window !== windowId && isLive(operation);
}

export function runningRefusal() {
  return fail(rejected('This action is still running in another window'));
}

export async function withOperationLock<T>(locked: Set<string>, opId: string, work: () => Promise<T>) {
  if (locked.has(opId)) return fail({ kind: 'rejected', reason: 'busy', message: 'This action is already running' });
  locked.add(opId);
  try {
    return await work();
  } finally {
    locked.delete(opId);
  }
}

export async function writeDiscard(
  services: Pick<Services, 'clock' | 'repo'>, operation: Operation, revision: number | 'any',
): Promise<Result<Operation>> {
  const discarded = { ...operation, state: 'discarded' as const, settledAt: services.clock.now() };
  const saved = await settled(() => services.repo.transaction({
    writes: [{ kind: 'op', id: operation.id, data: discarded, expectedRev: revision }],
  }));
  return saved.ok ? ok(discarded) : saved;
}

export function originalMissing(opId: string) {
  return fail(notFound('The saved action is no longer available', opId));
}

export async function discardCandidate(
  store: Store, opId: string, inLiveWindow: (operation: Operation) => boolean,
  readOperation: (opId: string) => Promise<Result<JournalRecord | null>>, revision?: number,
): Promise<Result<JournalRecord>> {
  const read = await readOperation(opId);
  if (!read.ok) return read;
  if (!read.value) return originalMissing(opId);
  if (revision !== undefined && revision !== read.value.revision) return operationChanged(opId);
  const { operation } = read.value;
  if (inLiveWindow(operation)) return runningRefusal();
  if (!store.interruptedOps().some((item) => item.id === opId)
    || (!isInterrupted(operation) && operation.state !== 'pending')) {
    return fail(rejected('Only a failed or interrupted action can be discarded'));
  }
  return ok(read.value);
}

export function operationChanged(recordId: string) {
  return fail({ kind: 'conflict', message: 'The saved action changed', recordId });
}

export async function previewDiscard(store: Store, opId: string, confirmations: ConfirmationRegistry) {
  const actor = store.get().user?.name;
  const read = await store.discardCandidate(opId);
  if (!read.ok) return read;
  const refused = store.commandAdmission(DiscardOperation.name);
  if (refused) return refused;
  if (!samePerson(store.get().user?.name, actor)) return operationChanged(opId);
  const { operation, revision } = read.value;
  const label = commandLabel(operation.command, operation.input);
  const affected = [{ kind: 'op' as const, id: opId, label, rev: revision }];
  return confirmations.publish('approve', affected, async () => {
    const discarded = await store.discardApproved(opId, revision, actor);
    return discarded.ok ? ok({ kind: 'action', data: { opId } }) : discarded;
  }, { commandLabel: label });
}

function undoTargets(store: Store, operation: Operation): string[] {
  const inverse = operation.inverse;
  const command = inverse && store.commandNamed(inverse.command);
  const parsed = command?.input.safeParse(inverse?.input);
  return [...new Set([
    operation.id,
    ...operation.targets,
    ...Object.keys(operation.resultRevs ?? {}),
    ...Object.keys(operation.results ?? {}).map((key) => key.slice(key.indexOf('/') + 1)),
    ...(command && parsed?.success ? command.targets(store.get(), parsed.data) : []),
  ])];
}

async function undoRecord(store: Store, opId: string): Promise<Result<JournalRecord>> {
  const read = await readJournalOperation(store.services.repo, opId);
  if (!read.ok) return read;
  return read.value ? ok(read.value) : originalMissing(opId);
}

// #1739: Undo reads the active install's operation again inside the same Store target queue as the inverse.
export async function undoOperation(
  store: Store, input: { opId: string }, live: () => boolean, submissionId?: string,
): Promise<Result<ActionOutcome>> {
  const actor = store.get().user?.name;
  const read = await undoRecord(store, input.opId);
  if (!read.ok) return read;
  const { dealId } = read.value.operation;
  if (dealId && store.get().deals[dealId] && store.get().dealLoad[dealId] !== 'loaded') {
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
  }
  if (!live()) return originalMissing(input.opId);
  const command = queuedUndo(store, input, read.value, actor);
  const result = await store.dispatchParsed(command, input, { submissionId });
  return result.ok ? ok({ kind: 'command', ...result.value }) : result;
}

// #1739: Hosted Undo retries carry the revision of the original operation into the inverse transaction.
export async function retainedUndo(store: Store, input: unknown, actor: string | undefined) {
  const parsed = z.strictObject({ opId: OpId, originalRevision: z.number().int().positive() }).safeParse(input);
  if (!parsed.success) return fail(rejected('The original action revision could not be read'));
  const read = await undoRecord(store, parsed.data.opId);
  if (!read.ok) return read;
  if (read.value.revision !== parsed.data.originalRevision) return operationChanged(parsed.data.opId);
  return ok(queuedUndo(store, parsed.data, read.value, actor, parsed.data.originalRevision));
}

function queuedUndo(
  store: Store, input: { opId: string }, record: JournalRecord, actor: string | undefined, revision?: number,
): typeof Undo {
  const targets = new Set(undoTargets(store, record.operation));
  let current: Result<JournalRecord> = ok(record);
  return {
    ...Undo,
    targets: () => [...targets],
    async prepare() {
      current = await undoRecord(store, input.opId);
    },
    plan(state, _, ctx) {
      const refused = store.commandAdmission(Undo.name);
      if (refused) return refused;
      if (!current.ok) return current;
      if (!samePerson(store.get().user?.name, actor)
        || undoTargets(store, current.value.operation).some((id) => !targets.has(id))) {
        return operationChanged(input.opId);
      }
      if (revision !== undefined && current.value.revision !== revision) return operationChanged(input.opId);
      return planUndo(state, current.value.operation, ctx, current.value.revision);
    },
  };
}

type DropOperation = (id: string, revision: number, operation: Operation) => Promise<Result<void> | undefined>;

export async function discardApproved(
  store: Store, opId: string, revision: number, actor: string | undefined, locked: Set<string>,
  drop: DropOperation,
): Promise<Result<void>> {
  return withOperationLock(locked, opId, async () => {
    const read = await store.discardCandidate(opId, revision);
    const refused = store.commandAdmission(DiscardOperation.name);
    if (refused) return refused;
    if (!samePerson(store.get().user?.name, actor)) return operationChanged(opId);
    if (!read.ok) return read;
    return await drop(opId, revision, read.value.operation) ?? ok(undefined);
  });
}

// #1739: Journal the caller's words so an interruption keeps the work without replaying approval.
export function journalInput(input: unknown, hostedRequest: unknown, plan: Plan) {
  if (hostedRequest !== undefined) return { ...hostedRequest as object, confirmationRequired: true };
  const original = plan.upserts.find(({ kind, expectedRev }) => kind === 'op' && typeof expectedRev === 'number');
  // #1739: The pending Undo receipt keeps the original operation's CAS base on this install.
  if (original) return { ...input as object, originalRevision: original.expectedRev };
  return input;
}

export function needsNewConfirmation(input: unknown): boolean {
  return (input as { confirmationRequired?: unknown } | undefined)?.confirmationRequired === true;
}

export function interruptedOperations(operations: Record<string, Operation>): Operation[] {
  return Object.values(operations).filter(isInterrupted).sort((first, second) =>
    first.startedAt.localeCompare(second.startedAt));
}

export function journalTargets(plan: Plan, targets: string[]): string[] {
  return [...new Set([
    ...targets, ...plan.upserts.map(({ record }) => record.id), ...(plan.removes ?? []).map(({ id }) => id),
  ])];
}
