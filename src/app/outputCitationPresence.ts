import type { Store } from './store';
import type { Source } from '../domain/model';
import { checkPlacedSources } from '../backend/presentCitations';
import { noted } from '../ports/errorNotes';

/** New outputs share the citation acceptance check. Existing records keep their citations (#417). */
export function outputCitationPresence(store: Store, dealId: string, sources: Source[]) {
  const { docs } = store.services;
  return checkPlacedSources(docs.confirmPresent?.bind(docs), dealId, sources, (_, reason) => {
    noted(reason, 'accepting output citations');
  });
}
