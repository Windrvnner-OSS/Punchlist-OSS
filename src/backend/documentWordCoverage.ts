/** Check the loaded word index independently of the document sightings. */
import fs from 'node:fs';
import { docIdFor } from '../domain/documentId';
import type { DocPlace, DocRecord, Listed } from './documents';
import { insideRoot } from './insideRoot';
import { needsFileProperties } from './fileProperties';
import { ATTACHED } from './roomPath';
import type { WordIndex } from './wordIndex';

type WordCoverage = Pick<WordIndex, 'built' | 'has'>;

/** An unchanged listing still needs a run if the word index is missing an entry (#1023). */
export function wordsIndexed(
  index: WordCoverage | undefined, dealId: string, files: Listed[],
  hashes: Record<string, { hash: string }>,
): boolean {
  if (!index) return true;
  if (!index.built(dealId)) return false;
  return files.every((file) => {
    if (!file.size || file.unreadable) return true;
    const saved = hashes[file.abs];
    return !!saved && index.has(dealId, docIdFor(saved.hash));
  });
}

/** Attachments have no folder listing. Retry an available attachment whose words or properties need a read. */
export function attachmentNeedsRead(
  index: WordCoverage | undefined, dealId: string, attachments: string, records: () => Iterable<DocRecord>,
  propertySourceMatches: (place: DocPlace, hash: string) => boolean,
): boolean {
  index?.built(dealId);
  for (const record of records()) {
    const needsWords = index && !index.has(dealId, record.docId);
    for (const place of [record, ...(record.copies ?? [])]) {
      if (place.folder !== ATTACHED) continue;
      if (!needsWords) {
        if (!needsFileProperties(record.properties, place.name)) continue;
        if (propertySourceMatches(place, record.hash)) return true;
        continue;
      }
      const file = insideRoot(attachments, place.rel);
      if (file && fs.existsSync(file)) return true;
    }
  }
  return false;
}
