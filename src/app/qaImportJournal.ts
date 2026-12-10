import { Operation } from '../domain/model';
import { fail, ok, type Result } from '../domain/result';
import type { Loaded, Repository, Transaction } from '../ports';
import { settled } from './settled';
import type { Store } from './store';

const CANNOT_CLEAR_IMPORT = 'Couldn’t clear the previous import.';

export type QaStepAdmission = () => Result<never> | undefined;

export const reportFailureToCaller = { quietRefusal: () => true };

export async function findQaImportStep(store: Store, key: string, command: string) {
  const read = await settled(() => store.services.repo.list('op'));
  if (!read.ok) return read;
  const matching = read.value.flatMap((loaded) => {
    const parsed = Operation.safeParse(loaded.envelope.data);
    if (!parsed.success || parsed.data.command !== command || parsed.data.idempotencyKey !== key) return [];
    return [parsed.data];
  }).sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  return ok(matching.find((operation) => operation.state !== 'discarded') ?? matching[0]);
}

/** All writes in a retained import resume their own journal entry and original revisions (#270). */
export async function resumeQaImportStep(
  store: Store, key: string | undefined, command: string, fresh: () => Promise<Result<unknown>>,
  admit?: QaStepAdmission,
): Promise<Result<void>> {
  const found = key ? await findQaImportStep(store, key, command) : ok(undefined);
  if (!found.ok) return found;
  // #1739: A journal lookup can outlast the actor, session or submission that requested it.
  const refused = admit?.();
  if (refused) return refused;
  const operation = found.value;
  if (operation?.state === 'succeeded') return settled(() => store.refreshCommittedImportStep(operation));
  if (operation?.state === 'discarded') {
    return fail({ kind: 'rejected', message: 'This import was discarded. Start over or choose another file.' });
  }
  const result = await settled(async () => {
    const checkStep = (current?: Operation) => {
      if (current && (current.idempotencyKey !== key || current.command !== command)) {
        return fail({ kind: 'conflict', message: 'The saved import action changed' });
      }
      return admit?.();
    };
    const sent = operation ? await store.retryOp(operation.id, { ...reportFailureToCaller, admit: checkStep })
      : await fresh();
    return sent ?? stillRunningImport();
  });
  if (!result.ok) return result;
  const recorded = operation && store.get().ops[operation.id];
  return recorded?.state === 'succeeded' ? settled(() => store.refreshCommittedImportStep(recorded)) : ok(undefined);
}

function stillRunningImport() {
  return fail({ kind: 'rejected', message: 'This import is still running. Retry after it finishes.' });
}


/** Retire unfinished work without touching a live write or releasing its correlation early. */
export function retireImportOperation(
  operation: Operation, abandon: boolean,
  status: {
    failedHere: boolean;
    live(): boolean;
    rerunning: boolean;
    now(): string;
  },
): Operation | undefined {
  if (operation.state === 'interrupted' && !abandon) return;
  if (operation.state === 'pending' && (!abandon || (status.live() && !status.failedHere))) return;
  if (abandon && status.rerunning) return;
  if (!abandon) return { ...operation, idempotencyKey: undefined };
  return { ...operation, state: 'discarded', settledAt: status.now() };
}

export async function releaseImportJournal(
  repo: Repository, key: string, abandon: boolean,
  row: {
    parse(loaded: Loaded): Operation | null;
    revise(operation: Operation): Operation | undefined;
  },
  admit?: QaStepAdmission,
): Promise<Result<Record<string, Operation> | null>> {
  const read = await settled(() => repo.list('op'));
  if (!read.ok) return read;
  const writes: Transaction['writes'] = [];
  const released: Record<string, Operation> = {};
  for (const loaded of read.value) {
    const operation = row.parse(loaded);
    if (operation?.idempotencyKey !== key) continue;
    // Keep the outcome linked until the kept file is durably gone.
    if (abandon && ['succeeded', 'discarded'].includes(operation.state)) continue;
    const next = row.revise(operation);
    if (!next) return ok(null);
    writes.push({ kind: 'op', id: operation.id, data: next, expectedRev: loaded.rev });
    released[operation.id] = next;
  }
  const refused = admit?.();
  if (refused) return refused;
  if (!writes.length) return ok(released);
  const result = await settled(() => repo.transaction({ writes }));
  if (result.ok) return ok(released);
  if (!abandon) return result;
  // biome-ignore lint/plugin: render-error allowance, area PR 14
  return fail({ ...result.error, message: `${CANNOT_CLEAR_IMPORT} ${result.error.message}` });
}
