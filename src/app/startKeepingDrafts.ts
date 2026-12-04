import type { ActionOutcome } from './dispatchCatalog';
import type { Result } from '../domain/result';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

export function startKeepingDrafts(store: Store): Promise<Result<ActionOutcome>> {
  return windowCatalog(store).dispatch({ name: 'StartKeepingWindowDrafts', input: {} });
}
