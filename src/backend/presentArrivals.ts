import type { DocRecord } from './documents';
import { documentImpactPrompt, fencedArrivals } from './fencedPrompts';
import { checkPlacedSources } from './presentCitations';
import {
  documentListingPart, prepareSources, sourceKey, type ConfirmPresent, type MissingSource, type Preparation,
} from './presentSources';

type Line = { id: string; text: string };
type AttachedSources = { listing: string; files: string[]; preparation: Preparation; ranges?: boolean };

export function preparedImpact(
  dealId: string, docs: DocRecord[], lines: Line[], findings: Line[], hasClosed: boolean, items: Line[],
  attached: AttachedSources | undefined, descriptionFields: string,
) {
  const parts = lines.map((line) => documentListingPart(dealId, line.id, fencedArrivals([line])));
  const base = attached?.preparation;
  const preparation = prepareSources(
    [...(base?.sources ?? []), ...docs.map((rec) => ({ dealId, rec }))],
    base?.listing, [...(base?.parts ?? []), ...parts],
  );
  return {
    files: attached?.files ?? [], preparation,
    ...documentImpactPrompt(
      parts.map(({ text }) => text).join('\n'), findings, hasClosed, items,
      attached && { listing: attached.listing, descriptionFields, ranges: attached.ranges },
    ),
  };
}

/** Only save descriptions of arrivals that were sent and are still available (#417). */
export async function presentDescriptionIds(
  confirm: ConfirmPresent | undefined, report: MissingSource, attached: { dealId: string; docs: DocRecord[] },
  preparation: Preparation,
): Promise<Set<string>> {
  const { dealId, docs } = attached;
  const refs = docs.map(({ docId }) => ({ docId }));
  const gone = await checkPlacedSources(confirm, dealId, refs, report);
  return new Set(refs.map(({ docId }) => docId).filter((id) => {
    const key = sourceKey(dealId, id);
    return !gone.has(key) && !preparation.missing.has(key);
  }));
}
