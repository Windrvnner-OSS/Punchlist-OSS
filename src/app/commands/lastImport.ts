import type { Operation } from '../../domain/model';
import type { State } from '../state';

/** A retained import that changed no records has a receipt, but must not replace the last real Undo. */
function unchangedImport(operation: Operation): boolean {
  return operation.state === 'succeeded' && operation.targets.length === 0 && !!operation.results
    && Object.keys(operation.results).length === 0;
}

/**
 * This PC's most recent import into the deal, while it has not been undone: what "Undo last import" in the Q&A menu takes
 * back, at any time after. Only the last one, and only from the journal of the PC that made it.
 * Null while the latest real import is pending or undone. An unchanged import leaves the previous Undo available.
 */
export function lastImport(state: Pick<State, 'ops'>, dealId: string): Operation | undefined {
  const { latest } = latestImports(Object.values(state.ops));
  return undoableImport(latest.get(dealId));
}

function undoableImport(last: Operation | undefined) {
  return last?.state === 'succeeded' && !last.undoneBy && last.inverse?.command === 'RevertImport' && last.results
    ? last : undefined;
}

function keepNewest(imports: Map<string, Operation>, dealId: string, operation: Operation) {
  const held = imports.get(dealId);
  if (!held || (operation.startedAt.localeCompare(held.startedAt) || operation.id.localeCompare(held.id)) > 0) {
    imports.set(dealId, operation);
  }
}

function latestImports(operations: Iterable<Operation>) {
  const latest = new Map<string, Operation>();
  const done = new Map<string, Operation>();
  for (const operation of operations) {
    if (operation.command !== 'ImportQuestions' || unchangedImport(operation)) continue;
    const dealId = (operation.input as { dealId?: string } | undefined)?.dealId;
    if (dealId === undefined) continue;
    if (operation.state !== 'succeeded' && operation.state !== 'pending') continue;
    keepNewest(latest, dealId, operation);
    if (operation.state === 'succeeded') keepNewest(done, dealId, operation);
  }
  return { latest, done };
}

export function protectedImports(operations: Operation[], deals: Record<string, unknown>) {
  const { latest, done } = latestImports(operations);
  const protectedIds = new Set<string>();
  for (const dealId of Object.keys(deals)) {
    for (const imports of [latest, done]) {
      const operation = undoableImport(imports.get(dealId));
      if (operation) protectedIds.add(operation.id);
    }
  }
  return protectedIds;
}
