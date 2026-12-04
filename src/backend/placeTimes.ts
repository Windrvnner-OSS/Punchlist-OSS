import type { DocLine, DocPlace, DocRecord, FileTimes, Listed } from './documents';
import { ATTACHED } from './roomPath';

/** #1799: The first description keeps both the summary and the words read from the document with it. */
export function takeDescription(record: DocRecord, line: DocLine): void {
  if (line.summary === undefined || record.summary !== undefined) return;
  record.summary = line.summary;
  record.keywords = line.keywords ?? [];
  if (line.stated) record.stated = line.stated;
  delete record.undescribed;
}

/** #1800: The times of one listed file, left out when the file system gave none. */
export function timesOf(file: Pick<Listed, 'birthtimeMs' | 'mtimeMs'>): FileTimes {
  return {
    ...(file.birthtimeMs ? { created: file.birthtimeMs } : {}),
    ...(file.mtimeMs ? { modified: file.mtimeMs } : {}),
  };
}

/** #1800: A place keeps each PC's times as that PC last described them. */
export function takeTimes(place: DocPlace, line: DocLine): void {
  if (place.folder === ATTACHED) return;
  const { created, modified } = line;
  if (!created && !modified && !place.times?.[line.pc]) return;
  const times = { ...(created ? { created } : {}), ...(modified ? { modified } : {}) };
  place.times = { ...place.times, [line.pc]: times };
}

/** A place as recorded, with its per-PC times and none of the sightings. */
export function copyPlace(place: DocPlace): DocPlace {
  const { folder, rel, name, times } = place;
  return { folder, rel, name, ...(times ? { times } : {}) };
}
