import type { ToastAction } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { windowCatalog } from '../../src/app/windowCatalog';

export function runNoticeAction(store: Store, action: ToastAction | undefined) {
  if (!action?.intentId) throw new Error('Expected a notice intent');
  return windowCatalog(store).dispatch({ name: 'RunNotice', input: { intentId: action.intentId } });
}
