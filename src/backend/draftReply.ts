import { citedFromModel, markerPieces, renderCited } from '../domain/cite';
import { plainCited } from '../domain/citedValue';
import { overTarget } from '../domain/importExport';
import type { LenientUnit } from './citationUnits';

type DraftUnits<Source> = { units: LenientUnit[][]; sources: Source[] };

const references = (units: LenientUnit[][], sourceCount: number) =>
  new Set(units.flat().flatMap(({ sentence, cites }) => [
    ...cites, ...markerPieces(sentence, sourceCount).map((marker) => marker.ref),
  ]));

/** Drop units naming an earlier response by its shown id, not by a question number (#286, #1105). */
export function withoutDraftCredits<Source>(
  reply: DraftUnits<Source>, shownIds: readonly string[],
): DraftUnits<Source> {
  const credited = (unit: LenientUnit) => shownIds.some((id) => unit.sentence.includes(id));
  if (!reply.units.some((paragraph) => paragraph.some(credited))) return reply;
  const kept = reply.units.map((paragraph) => paragraph.filter((unit) => !credited(unit))).filter((p) => p.length);
  const sourceCount = reply.sources.length;
  const cited = references(reply.units, sourceCount);
  const used = references(kept, sourceCount);
  const renumber = new Map<number, number>();
  const sources = reply.sources.filter((_, index) => {
    const ref = index + 1;
    if (cited.has(ref) && !used.has(ref)) return false;
    renumber.set(ref, renumber.size + 1);
    return true;
  });
  const units = kept.map((paragraph) => paragraph.map((unit) => ({
    ...unit,
    sentence: markerPieces(unit.sentence, sourceCount, true).map(({ text, ref }) => {
      const next = ref === undefined ? undefined : renumber.get(ref);
      return next === undefined || next === ref ? text : renderCited([{ cite: next }]);
    }).join(''),
    cites: unit.cites.map((ref) => renumber.get(ref) ?? ref),
  })));
  return { units, sources };
}

/** Count plain cell characters without charging the text budget for attached draft citations (#2062). */
export function draftOverTarget(text: string[], sourceCount: number): boolean {
  return overTarget(plainCited(citedFromModel(text.join('\n\n'), sourceCount)));
}
