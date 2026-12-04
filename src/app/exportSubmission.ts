import type { Store } from './store';
import { dispatchWindowExport, type WindowExportRequest } from './windowExport';

// #1739: Changes and submit share a live filter. A submitted filter stays fixed until the save settles.
export function exportSubmission<Filter>(
  store: Store, initial: Filter, request: (filter: Filter) => WindowExportRequest,
) {
  const dialog = store.get().ui.dialog;
  let filter = initial;
  let submitted = false;
  const current = () => !submitted && store.get().ui.dialog === dialog;
  return {
    current: () => filter,
    busy: () => submitted,
    close() {
      if (current()) store.ui({ dialog: null });
    },
    change(update: (filter: Filter) => Partial<Filter>) {
      if (current()) filter = { ...filter, ...update(filter) };
    },
    run() {
      if (!current()) return;
      submitted = true;
      return dispatchWindowExport(store, request(filter)).finally(() => { submitted = false; });
    },
  };
}
