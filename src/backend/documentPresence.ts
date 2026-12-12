import { windowsPath } from '../domain/sheets';
import type { DocPlace, DocRecord, DocumentsOptions } from './documents';
import { isGone, type Journal } from './documentJournal';
import { confirmDocumentPresence, hasLocalSighting, MissingSourceRead, unavailableSource } from './presence';
import { selectEvidence, type UnresolvedEvidence } from './evidenceSelection';
import type { Listed } from './roomListing';
import { ATTACHED } from './roomPath';
import type { WantedDoc } from './storeKeeper';

interface Locations extends Pick<DocumentsOptions, 'installId' | 'foldersNow'> {
  both(dealId: string): Journal;
  shut(dealId: string, ids: string[], kept: (place: DocPlace) => boolean): ReadonlyMap<string, string>;
  records(dealId: string): Map<string, DocRecord>;
  goneRecords(dealId: string): DocRecord[];
  matchingSharedCopy(dealId: string, doc: DocRecord): string | null;
  locate(
    dealId: string, doc: DocRecord, update: boolean, walks: Map<string, Promise<Listed[]>>,
  ): Promise<string | null>;
  wantedAt(dealId: string, doc: DocRecord, placeNow: () => string | undefined): WantedDoc;
}

export function documentPresence({
  both, records, goneRecords, matchingSharedCopy, locate, wantedAt, installId, foldersNow, shut,
}: Locations) {
  const inDeal = (dealId: string) => onDealPlaces(foldersNow?.(dealId));
  const placesOnDeal = (dealId: string) => placesMatching(inDeal(dealId));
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
    const kept = inDeal(dealId);
    const places = placesMatching(kept);
    return confirmDocumentPresence(journal, docIds, async (doc) => {
      if (isGone(journal.sight, doc.docId)) return null;
      const [first, ...copies] = places(doc);
      if (!first) return null;
      const retained = { ...doc, ...first, copies };
      const at = hasLocalSighting(journal, doc.docId, installId)
        ? await locate(dealId, retained, update, walks) : matchingSharedCopy(dealId, retained);
      if (at) located?.set(doc.docId, at);
      return at;
    }, (missing) => shut(dealId, missing.filter((id) => !isGone(journal.sight, id)), kept));
  }
  const wanted = wantedDocuments({ both, records, goneRecords, locate, wantedAt, onDeal }, checkLocations);

  return {
    keptPlaceOf, onDeal, placesOnDeal, confirmPresent, wanted,
    sightedForModel: (dealId: string, docIds: readonly string[]) => sightedForModel(both(dealId), docIds, installId),
  };
}

type CheckLocations = (
  dealId: string, docIds: readonly string[], located?: Map<string, string>, update?: boolean,
) => ReturnType<typeof confirmDocumentPresence>;

type WantedLocations = Pick<Locations, 'both' | 'records' | 'goneRecords' | 'locate' | 'wantedAt'> & {
  onDeal(dealId: string): (record: DocRecord) => boolean;
};

/** #417: A direct read locates its files. Model reads keep named inputs for preparation and dispatch. */
function wantedDocuments(
  { both, records, goneRecords, locate, wantedAt, onDeal }: WantedLocations, checkLocations: CheckLocations,
) {
  return async (dealId: string, docIds: string[], mode?: 'model' | 'plan'): Promise<WantedDoc[]> => {
    const { available, unavailable } = wantedInventory({ both, records, goneRecords, onDeal }, dealId, docIds, mode);
    const out: WantedDoc[] = [];
    const paths = new Map<string, string>();
    const walks = new Map<string, Promise<Listed[]>>();
    const confirm = (ids: readonly string[]) => checkLocations(dealId, ids, paths, true);
    for (const id of docIds) {
      const doc = available.get(id);
      if (!doc) {
        const omitted = unavailable.get(id);
        if (omitted) out.push(unresolvedWanted(omitted));
        continue;
      }
      if (!mode && !await cacheWantedPath(id, () => locate(dealId, doc, true, walks), paths)) continue;
      const source = wantedAt(dealId, doc, () => paths.get(id));
      out.push(wantedConfirmation(source, confirm, mode));
    }
    return out;
  };
}

function wantedConfirmation(
  source: WantedDoc, confirm: NonNullable<WantedDoc['confirm']>, mode?: 'model' | 'plan',
): WantedDoc {
  return { ...source, confirm, ...(mode === 'model' ? { confirmAtDispatch: true } : {}) };
}

async function cacheWantedPath(id: string, locate: () => Promise<string | null>, paths: Map<string, string>) {
  const at = await locate();
  if (!at) return false;
  paths.set(id, at);
  return true;
}

function wantedInventory(
  { both, records, goneRecords, onDeal }: Omit<WantedLocations, 'locate' | 'wantedAt'>,
  dealId: string, docIds: string[], mode?: 'model' | 'plan',
) {
  if (!mode) return { available: records(dealId), unavailable: new Map<string, UnresolvedEvidence>() };
  const selected = selectEvidence({
    all: (id) => both(id).docs, onDeal, goneRecords,
    records: (id) => [...records(id).values()].filter(onDeal(id)),
  }, dealId, { explicit: docIds, candidates: [] }, 0);
  return {
    available: new Map(selected.records.map((doc) => [doc.docId, doc])),
    unavailable: new Map(selected.unresolved.map((source) => [source.docId, source])),
  };
}

export function onDealPlaces(folders: string[] | null | undefined): (place: DocPlace) => boolean {
  if (!folders) return () => true;
  const have = new Set(folders.map(windowsPath));
  return (place) => place.folder === ATTACHED || have.has(windowsPath(place.folder));
}

export function placesMatching(kept: (place: DocPlace) => boolean) {
  return (doc: DocRecord): DocPlace[] => [doc, ...(doc.copies ?? [])].filter(kept);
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

/** #417: An unresolvable model input must reach the presence check with its own ID and reason. */
function unresolvedWanted(source: UnresolvedEvidence): WantedDoc {
  const { docId, name } = source;
  const reason = source.kind === 'unreadable' ? `${name}: ${source.reason}` : unavailableSource(name);
  return {
    docId,
    name,
    read: () => { throw new MissingSourceRead(name, new Error(reason)); },
    confirm: async () => ({ present: [], missing: [{ docId, reason }] }),
  };
}
