import { linkComparisonUploadLoss, type SourceLossLedger } from './checklistLosses';
import { checklistRun } from './checklistRunState';
import { sourceKey, type Preparation, type SourceRef } from './presentSources';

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
