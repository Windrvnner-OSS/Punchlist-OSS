import { fail, ok } from '../domain/result';
import type { Store } from './store';
import { windowCatalog, type WindowRequest } from './windowCatalog';

type FindingSave = Extract<WindowRequest, { name: 'CreateFinding' | 'EditFinding' | 'AttachDocumentToFinding' }>;

export async function commitFinding(store: Store, request: FindingSave) {
  const result = await windowCatalog(store).dispatch(request);
  if (!result.ok) return result;
  if (result.value.kind !== 'command') return fail({ kind: 'rejected', message: 'The finding was not saved' });
  return ok(result.value);
}
