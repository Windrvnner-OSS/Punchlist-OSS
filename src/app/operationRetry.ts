import { samePerson } from '../domain/names';
import type { Operation } from '../domain/model';
import { fail, ok, rejected, type Failure, type Result } from '../domain/result';
import type { Command } from './command';
import { Undo } from './commands/undo';
import {
  isInterrupted, needsNewConfirmation, operationChanged, originalMissing, retainedUndo,
  retryConfirmationRefusal, runningRefusal, withOperationLock, type JournalRecord,
} from './operationControls';
import { isCorrelatedQaImport, reopenQaImport, type QaImportReopened } from './qaImport';
import type { ExecuteOptions, Store } from './store';

type RetryResult = { opId: string; unchanged?: boolean; reopened?: QaImportReopened };
type RetryOptions = Pick<ExecuteOptions, 'quietRefusal' | 'admit'> & {
  approved?: { command: Command<any>; input: unknown };
};
type ValidateRetry = NonNullable<ExecuteOptions['validateRetry']>;
type Authorize = (operation: Operation) => Result<never> | undefined;
type RetryRuntime = {
  locks: Set<string>;
  journal(id: string): Promise<Result<JournalRecord | null>>;
  reconcile(id: string, operation?: Operation): void;
  settledRevision(operation: Operation): Result<'succeeded'> | undefined;
  discarded(operation: Operation): Result<never>;
  reload(ids: string[]): Promise<boolean>;
  revisionOf(id: string): number | undefined;
  reconcileReceipt(operation: Operation): Result<RetryResult> | undefined;
  pendingElsewhere(operation: Operation): boolean;
  unwritten(id: string): boolean;
  refuse(failure: Failure, opts: RetryOptions, message?: string): Result<never>;
  replay(command: Command<any, any>, operation: Operation, opts: ExecuteOptions): Promise<Result<RetryResult>>;
};

export class OperationRetry {
  constructor(private readonly store: Store, private readonly runtime: RetryRuntime) {}

  // #1739: Read the journal under the same lock as Discard, including for cold deals.
  run(opId: string, opts: RetryOptions = {}, authorize?: Authorize): Promise<Result<RetryResult>> {
    const actor = this.store.get().user?.name;
    return withOperationLock(this.runtime.locks, opId, async () => {
      const read = await this.runtime.journal(opId);
      if (!read.ok) return this.runtime.refuse(read.error, opts);
      if (!read.value) {
        this.runtime.reconcile(opId);
        return originalMissing(opId);
      }
      const { operation, revision } = read.value;
      const settled = this.runtime.reconcileReceipt(operation);
      if (settled) return settled;
      const admit = (current: Operation) => this.admission(current, opts, actor, authorize);
      const refused = admit(operation);
      if (refused) return refused;
      const validateRetry: ValidateRetry = (current, currentRevision) =>
        admit(current) ?? (revision === currentRevision ? undefined : operationChanged(opId));
      return this.replay(operation, opts, validateRetry, actor, !!authorize);
    });
  }

  async revision<I, In>(
    command: Command<I, In>, input: I, opId: string, opts: ExecuteOptions,
  ): Promise<Result<number | 'succeeded'>> {
    const loaded = await this.runtime.journal(opId);
    if (!loaded.ok) return this.runtime.refuse(loaded.error, opts);
    if (!loaded.value) this.runtime.reconcile(opId);
    if (!loaded.value || loaded.value.operation.command !== command.name) {
      return fail(rejected('This action has already finished'));
    }
    const { operation, revision } = loaded.value;
    if (operation.state === 'discarded') return this.runtime.discarded(operation);
    const refused = opts.validateRetry?.(operation, revision);
    if (refused && !refused.ok) return refused;
    const settled = this.runtime.settledRevision(operation);
    if (settled) return settled;
    const recorded = command.input.safeParse(retryInput(operation));
    if (!recorded.success || JSON.stringify(recorded.data) !== JSON.stringify(input)) {
      return fail(rejected('The saved action has different input'));
    }
    if (this.runtime.pendingElsewhere(operation)) return runningRefusal();
    const bases = await this.checkBases(operation, opts);
    if (!bases.ok) return bases;
    const rechecked = opts.validateRetry && await this.recheck(opId, opts.validateRetry);
    return rechecked && !rechecked.ok ? rechecked : ok(revision);
  }

  // #1739: Revision checks also cover changes during a durable base refresh.
  async recheck(opId: string, validate: ValidateRetry) {
    const latest = await this.runtime.journal(opId);
    if (!latest.ok) return latest;
    if (!latest.value) {
      this.runtime.reconcile(opId);
      return originalMissing(opId);
    }
    const { operation, revision } = latest.value;
    if (operation.state === 'discarded') return this.runtime.discarded(operation);
    return validate(operation, revision) ?? ok(undefined);
  }

  async checkBases(
    operation: Pick<Operation, 'baseRevs'>, opts: ExecuteOptions,
    guidance = '; Discard it, then make the change again',
  ): Promise<Result<void>> {
    const bases = operation.baseRevs ?? {};
    if (!(await this.runtime.reload(Object.keys(bases)))) {
      const message = 'The saved records could not be loaded. Nothing was written.';
      return this.runtime.refuse({ kind: 'unreachable', message }, opts);
    }
    if (Object.entries(bases).some(([id, rev]) => this.runtime.revisionOf(id) !== rev)) {
      const message = 'This was changed since, so retrying would write over newer work. Nothing was written' + guidance;
      return this.runtime.refuse(rejected(opts.quietRefusal ? message : 'Changed since'), opts, message);
    }
    return ok(undefined);
  }

  private async replay(
    operation: Operation, opts: RetryOptions, validateRetry: ValidateRetry, actor: string | undefined, reopen: boolean,
  ): Promise<Result<RetryResult>> {
    const { id: opId, command, input } = operation;
    if (reopen && isCorrelatedQaImport(operation)) {
      const result = await reopenQaImport(this.store, operation, () => this.recheck(opId, validateRetry));
      return result.ok ? ok({ opId, reopened: result.value }) : result;
    }
    const approved = opts.approved;
    const selected = approved ? ok(approved.command) : await retryCommand(this.store, command, input, opId, actor);
    if (!selected.ok) return selected;
    const replayable = { ...operation, input: retryInput(operation) };
    const approval = approved ? { retryApproved: true, hostedRequest: approved.input } : {};
    return this.runtime.replay(selected.value, replayable, { ...opts, ...approval, validateRetry });
  }

  private admission(operation: Operation, opts: RetryOptions, actor: string | undefined, authorize?: Authorize) {
    if (this.runtime.pendingElsewhere(operation)) return runningRefusal();
    // #1739: A refused interruption marker can leave the durable row pending.
    const unwritten = operation.state === 'pending' && this.runtime.unwritten(operation.id);
    if (!isInterrupted(operation) && !unwritten) {
      return fail({ kind: 'rejected', message: 'Only a failed or interrupted action can be retried' });
    }
    if (needsNewConfirmation(operation.input) && !matchesApproval(operation, opts.approved)) {
      return this.runtime.refuse(retryConfirmationRefusal(), opts);
    }
    if (!samePerson(this.store.get().user?.name, actor)) return operationChanged(operation.id);
    return this.store.commandAdmission(operation.command, opts) ?? opts.admit?.(operation) ?? authorize?.(operation);
  }
}

// #1739: Only the originating notice can supply the original plan guard for this journal entry.
function matchesApproval(operation: Operation, approved: RetryOptions['approved']) {
  if (!approved || operation.command !== approved.command.name) return false;
  const recorded = approved.command.input.safeParse(retryInput(operation));
  return recorded.success && JSON.stringify(recorded.data) === JSON.stringify(approved.input);
}

// #1775: Strip retired import choices only when reading an operation written by an older build.
function retryInput({ command, input }: Operation): unknown {
  if (command !== 'ImportQuestions' || !input || typeof input !== 'object') return input;
  const { mode: _mode, leftOut: _leftOut, ...current } = input as Record<string, unknown>;
  return current;
}

export async function retryCommand(
  store: Store, name: string, input: unknown, opId: string, actor: string | undefined,
): Promise<Result<Command<any, any>>> {
  // #1739: Legacy Undo entries have no original journal CAS, and keep their original record checks.
  if (name === Undo.name && input && typeof input === 'object' && 'originalRevision' in input) {
    return retainedUndo(store, input, actor);
  }
  // #1775: An interrupted append did not approve overwriting a match. Keep it available for review.
  if (name === 'ImportQuestions' && (input as { mode?: unknown } | undefined)?.mode === 'append') {
    return fail(rejected('This saved append needs a new import preview'));
  }
  const command = store.commandNamed(name);
  return command ? ok(command) : originalMissing(opId);
}
