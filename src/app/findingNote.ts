import { hasTexts, keptDrafts } from './keptText';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

export type FindingNote = { status: 'open' | 'closed'; text: string };

const isNoteDraft = (value: unknown): value is FindingNote =>
  hasTexts('text', 'status')(value) && (value.status === 'open' || value.status === 'closed');

export const noteDrafts = keptDrafts('closing-note', isNoteDraft);
const pending = new Set<string>();

// #1739: Submit the latest kept words and leave any edit made during the save in the draft.
export async function saveFindingNote(store: Store, dealId: string, findingId: string) {
  const current = noteDrafts.get(findingId);
  if (!current || pending.has(findingId)) return false;
  const { status, text } = current;
  pending.add(findingId);
  const result = await windowCatalog(store).dispatch({
    name: 'SetFindingStatus', input: { dealId, findingId, status, note: text.trim() || undefined },
  }).finally(() => pending.delete(findingId));
  return result.ok && noteDrafts.get(findingId) === current;
}
