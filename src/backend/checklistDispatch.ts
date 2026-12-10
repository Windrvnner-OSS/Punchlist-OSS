import { expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import type { Sent } from './agentKit';
import type { Checked } from './ownReads';
import { linkComparisonUploadLoss, recordLiveLoss, type SourceLossLedger } from './checklistLosses';
import { checklistRun } from './checklistRunState';
import { preparedPresent, SOURCE_GONE, sourceKey, type Preparation, type SourceRef } from './presentSources';

/** #417: A single row isolates live losses from its current selection, not from carried citations. */
export async function dispatchSingleChecklistRow<T>(
  preparation: Preparation, chosen: readonly SourceRef[], dispatch: () => Promise<T>,
): Promise<T> {
  preparation.isolateOnMissing = new Set(chosen.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)));
  try {
    return await dispatch();
  } finally {
    const ledger = checklistRun.getStore()?.losses;
    if (ledger) linkDroppedComparisons(preparation, ledger);
  }
}

/** #417: A dependent notice points to the failed clean upload without recording a second upload failure. */
function linkDroppedComparisons(preparation: Preparation, ledger: SourceLossLedger): void {
  for (const { dealId, rec, requires } of preparation.sources) {
    if (!requires) continue;
    const key = sourceKey(dealId, rec.docId);
    const clean = sourceKey(dealId, requires.docId);
    if (preparation.missing.has(key) && preparation.excluded?.has(clean)) {
      linkComparisonUploadLoss(ledger, key, requires.dependent, clean);
    }
  }
}

export type DispatchChecklistInput = {
  items: ChecklistItem[];
  planned: ReadonlyMap<string, ReadonlySet<string>>;
  using: readonly Sent[];
  carried?: ReadonlyMap<string, readonly Sent[]>;
  preparation: Preparation;
  ledger: SourceLossLedger;
  ask: (items: ChecklistItem[], using: readonly Sent[]) => Promise<Checked>;
};

/** #417: Rebuild a checklist ask only after a new chosen source is lost. */
export async function dispatchChecklistRows({
  items, planned, carried, using, preparation, ledger, ask,
}: DispatchChecklistInput): Promise<Checked> {
  const missing = new Map<string, string>();
  const keyOf = ({ dealId, rec }: SourceRef) => sourceKey(dealId, rec.docId);
  const choices = new Map(items.map(({ id }) => [id, new Set(preparation.sources.flatMap((doc) => {
    if (!planned.get(id)?.has(doc.rec.docId) && !carried?.get(id)?.some((source) => keyOf(source) === keyOf(doc))) {
      return [];
    }
    return [keyOf(doc), ...(doc.requires ? [sourceKey(doc.dealId, doc.requires.docId)] : [])];
  }))]));
  const owners = new Set([...choices.values()].flatMap((keys) => [...keys]));
  preparation.checklistMissing = missing;
  for (;;) {
    const active = items.filter(({ id }) => {
      const keys = choices.get(id)!;
      return ![...keys].some((key) => missing.has(key)) || [...keys].some((key) => !missing.has(key)
        && !preparation.excluded?.has(key));
    });
    const viable = using.filter(({ dealId, rec }) => preparedPresent(preparation, dealId, rec.docId));
    if (!active.length || !viable.length) return null;
    preparation.isolateOnMissing = owners;
    try {
      return await ask(active, viable);
    } catch (error) {
      expected(error, SOURCE_GONE);
      const before = missing.size;
      for (const [key, reason] of preparation.missing) {
        if (owners.has(key)) recordLiveLoss(ledger, key, reason);
        missing.set(key, reason);
      }
      if (missing.size === before) throw error;
    } finally {
      linkDroppedComparisons(preparation, ledger);
    }
  }
}
