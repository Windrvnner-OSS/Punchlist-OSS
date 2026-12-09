import type { Store } from './store';
import type { Question, Source } from '../domain/model';
import { draftCitationStart, markerPieces, withoutAbsentMarkers } from '../domain/cite';
import { sourceKey } from '../backend/presentSources';
import { checkPlacedSources } from '../backend/presentCitations';
import { noted } from '../ports/errorNotes';

/** New outputs share the citation acceptance check. Existing records keep their citations (#417). */
export function outputCitationPresence(store: Store, dealId: string, sources: Source[]) {
  const { docs } = store.services;
  return checkPlacedSources(docs.confirmPresent?.bind(docs), dealId, sources, (_, reason) => {
    noted(reason, 'accepting output citations');
  });
}

/** #417: An exported response changes only its citation markers, not the accepted words. */
export async function outputResponseCitations(store: Store, dealId: string, questions: Question[]) {
  const ai = questions.filter(({ provenance }) => provenance?.origin === 'ai');
  const gone = await outputCitationPresence(store, dealId, ai.flatMap(({ provenance }) => provenance?.sources ?? []));
  return new Map(ai.map((question) => {
    const sources = question.provenance?.sources;
    const response = withoutAbsentMarkers(question.response, sources);
    if (!gone.size || !sources?.length) return [question.id, response];
    const first = draftCitationStart(response, sources[0].draftCitationPrefixLength);
    const kept = new Map<number, number>();
    for (const [index, source] of sources.entries()) {
      if (!gone.has(sourceKey(source.dealId ?? dealId, source.docId))) kept.set(index + 1, kept.size + 1);
    }
    return [question.id, response.slice(0, first) + projectMarkers(response.slice(first), sources.length, kept)];
  }));
}

function projectMarkers(response: string, count: number, kept: ReadonlyMap<number, number>): string {
  let projected = '';
  for (const { text, ref } of markerPieces(response, count, true)) {
    if (ref === undefined) projected += text;
    else if (kept.has(ref)) projected += `[${kept.get(ref)}]`;
    else projected = projected.replace(/[ \t]$/, '');
  }
  return projected;
}
