import { plural } from '../domain/counts';
import { fail, ok, rejected, type Result } from '../domain/result';
import type { Store } from './store';
import type { FindingExportFilter, QaExportFilter, SheetExport } from './transfer';
import { windowCatalog } from './windowCatalog';

export type WindowExportRequest =
  | { name: 'ExportQuestions'; input: QaExportFilter & { dealId: string } }
  | { name: 'ExportFindings'; input: FindingExportFilter & { dealId: string } };

/** #1739: Both registered window export actions return a SheetExport through the catalog's action envelope. */
export async function dispatchWindowExport(store: Store, request: WindowExportRequest): Promise<Result<SheetExport>> {
  const dialog = store.get().ui.dialog;
  const result = await windowCatalog(store).dispatch(request);
  if (!result.ok) return fail({
    ...result.error, message: `Couldn’t build the export: ${result.error.message}`,
  });
  if (result.value.kind !== 'action') return fail(rejected('The export did not return a file result'));
  const file = result.value.data as SheetExport;
  if (file.status === 'saved') {
    if (dialog && store.get().ui.dialog === dialog) store.ui({ dialog: null });
    const word = request.name === 'ExportQuestions' ? 'question' : 'finding';
    store.toast(`Exported ${plural(file.rows, word)} to Excel`, 'done');
  }
  return ok(file);
}
