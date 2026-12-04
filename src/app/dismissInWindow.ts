import { sameSuggestionPair } from '../domain/suggestionPair';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

/**
 * Puts a suggested question away through the catalog. The caller can close its unchanged pane while a refused
 * write waits for Retry, since the card is already hidden (#1120).
 */
export async function dismissAndCheckPane(
  store: Store, conversation: string, answerId: string, questionId: string,
): Promise<boolean> {
  const side = store.get().ui.side;
  const result = await windowCatalog(store).dispatch({
    name: 'DismissSuggestion', input: { conversation, answerId, questionId },
  });
  const state = store.get();
  if (side !== state.ui.side || side?.kind !== 'question' || side.id !== questionId || side.answer !== answerId) {
    return false;
  }
  const pair = { answer: answerId, question: questionId };
  const putAway = state.suggested[conversation]?.some((fact) => fact.putAway && sameSuggestionPair(fact, pair));
  return result.ok || putAway === true;
}
