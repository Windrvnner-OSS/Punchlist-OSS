import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

/**
 * Puts a suggested question away through the catalog. True when it was saved and the side pane still shows what it
 * showed when the dismissal started, so the caller may close that pane.
 */
export async function dismissedBesideSame(
  store: Store, conversation: string, answerId: string, questionId: string,
): Promise<boolean> {
  const side = store.get().ui.side;
  const result = await windowCatalog(store).dispatch({
    name: 'DismissSuggestion', input: { conversation, answerId, questionId },
  });
  return result.ok && store.get().ui.side === side;
}
