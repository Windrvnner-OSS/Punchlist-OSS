import { closedWhy } from './checkAway';
import { docIdFor } from '../domain/documentId';
import { placeKey, type Journal } from './documentJournal';
import type { DocPlace, DocRecord, Listed } from './documents';
import type { Fingerprint } from './fingerprintFile';

/** A source's identity within a deal, independent of its store or local path. */
export const sourceKey = (dealId: string, docId: string) => `${dealId}/${docId}`;

export type PresenceCheck = { present: string[]; missing: { docId: string; reason: string }[] };

/** The original local file vanished before its bytes could be read, not a provider refusal. */
export const unavailableSource = (name: string) => `${name} left this PC's copy or is not available here.`;

export class MissingSourceRead extends Error {
  constructor(name: string, cause?: unknown) {
    super(unavailableSource(name), { cause });
  }
}

export function hasLocalSighting(journal: Journal, docId: string, pc: string): boolean {
  for (const place of journal.sight.get(docId)?.places.values() ?? []) {
    if (place.by.has(pc)) return true;
  }
  return false;
}

export function allSighted(
  journal: Journal, pc: string, folder: string, files: Listed[],
  fingerprint: (file: string) => Fingerprint | undefined,
): boolean {
  return files.every((file) => {
    const known = fingerprint(file.abs);
    return !!known && !!journal.sight.get(docIdFor(known.hash))?.places.get(placeKey(folder, file.rel))?.by.has(pc);
  });
}

/** Only a PC with its own standing sighting can say that a document left. */
export function recordDepartures(
  journal: Journal, pc: string, folder: string, files: Listed[], shut: string[],
  found: Map<string, Set<string>>, unread: Set<string>,
  confirm: (place: DocPlace, hash: string) => boolean, left: (id: string, place: DocPlace) => void,
): void {
  if (!files.length) return;
  for (const [id, sighting] of journal.sight) {
    for (const [key, place] of sighting.places) {
      if (!canReportDeparture(place, key, pc, folder, unread, shut)) continue;
      const hash = journal.docs.get(id)?.hash;
      if (hash && placeWasLost(id, place, hash, found.get(key), confirm)) left(id, place);
    }
  }
}

/** #413: a closed subfolder or a failed file read is not evidence of departure. */
function canReportDeparture(
  place: DocPlace & { by: ReadonlySet<string> }, key: string, pc: string, folder: string,
  unread: ReadonlySet<string>, shut: readonly string[],
): boolean {
  return place.folder === folder && place.by.has(pc) && !unread.has(key)
    && !shut.some((closed) => place.rel.startsWith(`${closed}/`));
}

/** A replacement at the same place proves departure. An unlisted place needs a disk check. */
function placeWasLost(
  id: string, place: DocPlace, hash: string, found: ReadonlySet<string> | undefined,
  confirm: (place: DocPlace, hash: string) => boolean,
): boolean {
  return found ? !found.has(id) : confirm(place, hash);
}

export async function confirmDocumentPresence(
  journal: Journal, ids: readonly string[], locatePresent: (doc: DocRecord) => Promise<string | null>,
  closedFolders: (ids: string[]) => ReadonlyMap<string, string>,
): Promise<PresenceCheck> {
  const result: PresenceCheck = { present: [], missing: [] };
  const missing: string[] = [];
  for (const docId of ids) {
    const record = journal.docs.get(docId);
    if (record && await locatePresent(record)) result.present.push(docId);
    else missing.push(docId);
  }
  const closed = missing.length ? closedFolders(missing) : undefined;
  for (const docId of missing) {
    const folder = closed?.get(docId);
    const name = journal.docs.get(docId)?.name || docId;
    result.missing.push({ docId, reason: folder ? closedWhy([folder]) : unavailableSource(name) });
  }
  return result;
}
