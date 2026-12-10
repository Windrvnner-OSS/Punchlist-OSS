import { sourceKey, type Preparation, type SourceRef } from './presentSources';

/** #417: A single row isolates live losses from its current selection, not from carried citations. */
export function dispatchSingleChecklistRow<T>(
  preparation: Preparation, chosen: readonly SourceRef[], dispatch: () => Promise<T>,
): Promise<T> {
  preparation.isolateOnMissing = new Set(chosen.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)));
  return dispatch();
}
