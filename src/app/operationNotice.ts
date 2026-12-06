import { samePerson } from '../domain/names';
import type { Operation } from '../domain/model';
import { fail, ok, type Failure, type Result } from '../domain/result';
import type { Command } from './command';
import { Undo } from './commands/undo';
import { isInterrupted, operationChanged, readJournalOperation, withOperationLock } from './operationControls';
import { showOperationFailure } from './operationFailure';
import { retryCommand, type OperationRetry } from './operationRetry';
import type { DispatchOptions, Store } from './store';
import type { NoticeIntents, NoticeWork } from './noticeIntents';

type NoticeRuntime = {
  intents: NoticeIntents;
  locks: Set<string>;
  checkBases: OperationRetry['checkBases'];
  reload(ids: string[]): Promise<boolean>;
  offline(): void;
  field(name: string): boolean;
  retryDraft(): ReturnType<NoticeIntents['create']>;
  recoverPending(operation: Operation, attempted: Operation): void;
};

type RetryIntent = {
  command: Command<any>;
  input: unknown;
  opId: string;
  idempotencyKey?: string;
  baseRevs: Record<string, number>;
  pending?: Operation;
  retryApproved?: boolean;
};

const quietRefusal = () => true;

// #1739: The notice keeps the originally admitted command input even if the caller later changes it.
function retryNotice(store: Store, runtime: NoticeRuntime, intent: RetryIntent) {
  const { opId, pending } = intent;
  const actor = store.get().user?.name;
  const savedInput = structuredClone(intent.input);
  const savedRecovery = pending ? structuredClone(pending.input) : savedInput;
  return runtime.intents.create('Retry', 'modelService', async (retry, live) => {
    const admit = () => live() && samePerson(store.get().user?.name, actor) ? undefined : operationChanged(opId);
    const next = await withOperationLock(runtime.locks, opId, async () => {
      const read = await readJournalOperation(store.services.repo, opId);
      // #1739: A read refusal leaves the attempted pending write unverified.
      if (!read.ok) return keepRetryIntent(read, !!pending);
      const stale = admit();
      if (stale) return stale;
      if (read.value) {
        if (pending) runtime.recoverPending(read.value.operation, pending);
        return ok({ kind: 'retained' as const });
      }
      return replayFreshNotice(store, runtime, intent, { actor, admit, savedInput, savedRecovery });
    });
    if (!next.ok) return next;
    if (next.value.kind === 'command') return ok(next.value);
    const replay = intent.retryApproved ? async () => {
      const result = await store.retryOp(opId, {
        admit, quietRefusal, approved: { command: intent.command, input: savedInput },
      });
      return result.ok ? ok({ kind: 'command' as const, ...result.value }) : result;
    } : retry;
    return retryRetained(store, opId, replay);
  });
}

type FreshNotice = {
  actor: string | undefined;
  admit: NonNullable<DispatchOptions['admit']>;
  savedInput: unknown;
  savedRecovery: unknown;
};

async function replayFreshNotice(store: Store, runtime: NoticeRuntime, intent: RetryIntent, fresh: FreshNotice) {
  const { command, opId, idempotencyKey } = intent;
  const { actor, admit, savedInput, savedRecovery } = fresh;
  const validateFreshRetry = () => validateFreshNotice(store, runtime, intent, admit);
  const approval = intent.retryApproved ? { retryApproved: true, hostedRequest: savedInput } : {};
  const options = { idempotencyKey, freshRetryId: opId, validateFreshRetry, quietRefusal, admit, ...approval };
  // #1739: Even without a pending Undo row, reuse the original journal CAS.
  const selected = command.name === Undo.name
    ? await retryCommand(store, command.name, savedRecovery, opId, actor) : ok(command);
  if (!selected.ok) return selected;
  const result = await store.dispatchParsed(selected.value, savedInput, options);
  return result.ok ? ok({ kind: 'command' as const, ...result.value }) : result;
}

// #1739: A refused replay leaves the notice usable while its operation still needs recovery.
async function retryRetained(store: Store, opId: string, retry: Parameters<NoticeWork>[0]) {
  const result = await retry(opId);
  const operation = store.get().ops[opId];
  return result.ok ? result : keepRetryIntent(result, isInterrupted(operation));
}

function keepRetryIntent(result: { ok: false; error: Failure }, keepNotice: boolean) {
  return { ...result, keepNotice };
}

async function validateFreshNotice(
  store: Store, runtime: NoticeRuntime, { opId, command, baseRevs }: RetryIntent,
  admit: NonNullable<DispatchOptions['admit']>,
): Promise<Result<void>> {
  const opts = { quietRefusal };
  const bases = await runtime.checkBases({ baseRevs }, opts, '; make the change again');
  if (!bases.ok) return bases;
  const latest = await readJournalOperation(store.services.repo, opId);
  if (!latest.ok) return latest;
  return admit() ?? store.commandAdmission(command.name, opts)
    ?? (latest.value ? operationChanged(opId) : ok(undefined));
}

export function operationFailureNotices(store: Store, runtime: NoticeRuntime) {
  return (
    error: Failure, command: Command<any>, input: unknown, opId: string,
    opts: DispatchOptions, baseRevs: Record<string, number>, pending?: Operation,
  ) => showOperationFailure(store, error, command, input, opts, {
    offline: runtime.offline,
    field: runtime.field(command.name),
    retryDraft: runtime.retryDraft,
    reload: () => runtime.intents.create('Reload', 'local', async () => {
      const reloaded = await runtime.reload(command.targets(store.get(), input));
      return reloaded ? ok({ kind: 'action', data: null })
        : fail({ kind: 'unreachable', message: 'Could not reload the records' });
    }),
    retry: () => retryNotice(store, runtime, {
      command, input, opId, idempotencyKey: opts.idempotencyKey, baseRevs, pending, retryApproved: opts.retryApproved,
    }),
  });
}
