import { docIdFor } from '../domain/documentId';
import { placeKey, type Journal } from './documentJournal';
import type { DocPlace, DocRecord, Listed } from './documents';
import type { Fingerprint } from './fingerprintFile';

export type PresenceCheck = { present: string[]; missing: { docId: string; reason: string }[] };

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
      if (place.folder !== folder || !place.by.has(pc) || unread.has(key)) continue;
      if (shut.some((closed) => place.rel.startsWith(`${closed}/`))) continue;
      const at = found.get(key);
      const hash = journal.docs.get(id)?.hash;
      if (!hash || at?.has(id)) continue;
      if (at || confirm(place, hash)) left(id, place);
    }
  }
}

export async function confirmSightings(
  journal: Journal, pc: string, ids: readonly string[], locate: (doc: DocRecord) => Promise<string | null>,
): Promise<PresenceCheck> {
  const result: PresenceCheck = { present: [], missing: [] };
  for (const docId of ids) {
    const record = journal.docs.get(docId);
    if (record && hasLocalSighting(journal, docId, pc) && await locate(record)) result.present.push(docId);
    else {
      const name = record?.name || docId;
      result.missing.push({ docId, reason: `${name} left this PC's copy or is not available here.` });
    }
  }
  return result;
}
