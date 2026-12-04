import { dispatchCatalog } from './dispatchCatalog';
import type { Store } from './store';
import type { FindingExportFilter, QaExportFilter } from './transfer';
import { fail, notFound } from '../domain/result';

type WindowExportRequest =
  | { name: 'ExportQuestions'; input: QaExportFilter & { dealId: string } }
  | { name: 'ExportFindings'; input: FindingExportFilter & { dealId: string } };

/** #1739: File exports use the local catalog policy and the registered action schemas. */
export async function dispatchWindowExport(store: Store, request: WindowExportRequest) {
  // #1739: The local adapter must refuse new work once its Store is shutting down.
  if (store.quiescing) return fail(notFound('Catalog session is no longer available'));
  return dispatchCatalog(store, request, { kind: 'desktop' });
}
