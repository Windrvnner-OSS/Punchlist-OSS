import type { Store } from '../app/store';
import { windowCatalog } from '../app/windowCatalog';

export function showQaLogUpdate(store: Store, dealId: string) {
  return windowCatalog(store).dispatch({ name: 'UpdateQaLog', input: { dealId } });
}
