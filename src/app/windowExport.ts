import { fail, ok, rejected, type Result } from '../domain/result';
import type { Store } from './store';
import type { FindingExportFilter, QaExportFilter, SheetExport } from './transfer';
import { windowCatalog } from './windowCatalog';

export type WindowExportRequest =
  | { name: 'ExportQuestions'; input: QaExportFilter & { dealId: string } }
  | { name: 'ExportFindings'; input: FindingExportFilter & { dealId: string } };

/** #1739: Both registered window export actions return a SheetExport through the catalog's action envelope. */
export async function dispatchWindowExport(store: Store, request: WindowExportRequest): Promise<Result<SheetExport>> {
  const result = await windowCatalog(store).dispatch(request);
  if (!result.ok) return result;
  if (result.value.kind !== 'action') return fail(rejected('The export did not return a file result'));
  return ok(result.value.data as SheetExport);
}
