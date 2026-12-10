import { windowsPath } from '../domain/sheets';
import type { DocPlace, DocRecord, DocumentsOptions } from './documents';
import { isGone, type Journal } from './documentJournal';
import { confirmDocumentPresence, hasLocalSighting } from './presence';
import type { Listed } from './roomListing';
import { ATTACHED } from './roomPath';
import type { WantedDoc } from './storeKeeper';

interface Locations extends Pick<DocumentsOptions, 'installId' | 'foldersNow'> {
  both(dealId: string): Journal;
  records(dealId: string): Map<string, DocRecord>;
  matchingSharedCopy(dealId: string, doc: DocRecord): string | null;
  locate(
    dealId: string, doc: DocRecord, update: boolean, walks: Map<string, Promise<Listed[]>>,
  ): Promise<string | null>;
  wantedAt(dealId: string, doc: DocRecord, placeNow: () => string | undefined): WantedDoc;
}

export function documentPresence({
  both, records, matchingSharedCopy, locate, wantedAt, installId, foldersNow,
}: Locations) {
  const inDeal = (dealId: string) => onDealPlaces(foldersNow?.(dealId));
  const placesOnDeal = (dealId: string) => {
    const kept = inDeal(dealId);
    return (doc: DocRecord): DocPlace[] => [doc, ...(doc.copies ?? [])].filter(kept);
  };
  const keptPlaceOf = (dealId: string) => keptDocumentPlace(inDeal(dealId));
  const onDeal = (dealId: string) => {
    const kept = keptPlaceOf(dealId);
    return (doc: DocRecord) => !!kept(doc);
  };
  function confirmPresent(dealId: string, docIds: readonly string[]) {
    return checkLocations(dealId, docIds);
  }

  function checkLocations(
    dealId: string, docIds: readonly string[], located?: Map<string, string>, update = false,
  ) {
    const journal = both(dealId);
    const walks = new Map<string, Promise<Listed[]>>();
    const places = placesOnDeal(dealId);
    return confirmDocumentPresence(journal, docIds, async (doc) => {
      if (isGone(journal.sight, doc.docId)) return null;
      const [first, ...copies] = places(doc);
      if (!first) return null;
      const retained = { ...doc, ...first, copies };
      const at = hasLocalSighting(journal, doc.docId, installId)
        ? await locate(dealId, retained, update, walks) : matchingSharedCopy(dealId, retained);
      if (at) located?.set(doc.docId, at);
      return at;
    });
  }
  /** A direct request lists usable files now. Model requests defer the disk check to upload or dispatch. */
  async function wanted(dealId: string, docIds: string[], mode?: 'model' | 'plan'): Promise<WantedDoc[]> {
    const available = records(dealId);
    const out: WantedDoc[] = [];
    const paths = new Map<string, string>();
    const walks = new Map<string, Promise<Listed[]>>();
    const confirm = (ids: readonly string[]) => checkLocations(dealId, ids, paths, true);
    for (const id of docIds) {
      const doc = available.get(id);
      if (!doc) continue;
      if (!mode) {
        const at = await locate(dealId, doc, true, walks);
        if (!at) continue;
        paths.set(id, at);
      }
      const source = wantedAt(dealId, doc, () => paths.get(id));
      out.push({ ...source, confirm, ...(mode === 'model' ? { confirmAtDispatch: true } : {}) });
    }
    return out;
  }

  return {
    keptPlaceOf, onDeal, placesOnDeal, confirmPresent, wanted,
    sightedForModel: (dealId: string, docIds: readonly string[]) => sightedForModel(both(dealId), docIds, installId),
  };
}

function onDealPlaces(folders: string[] | null | undefined): (place: DocPlace) => boolean {
  if (!folders) return () => true;
  const have = new Set(folders.map(windowsPath));
  return (place) => place.folder === ATTACHED || have.has(windowsPath(place.folder));
}

/** Removed folders stop feeding new work but the known documents can still be opened from existing findings. */
function keptDocumentPlace(kept: (place: DocPlace) => boolean) {
  return (doc: DocRecord) => [doc, ...(doc.copies ?? [])].find(kept);
}

function sightedForModel(journal: Journal, docIds: readonly string[], installId: string): ReadonlySet<string> {
  return new Set(docIds.filter((id) => {
    if (hasLocalSighting(journal, id, installId)) return true;
    const doc = journal.docs.get(id);
    return !!doc && [doc, ...(doc.copies ?? [])].some((place) => place.folder === ATTACHED);
  }));
}
