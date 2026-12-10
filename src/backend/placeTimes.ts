import { control } from '../control';
import type { DocLine, DocPlace, DocRecord, FileTimes, Listed, SendFailure } from './documents';
import { ATTACHED } from './roomPath';

/** #1799: The first description keeps both the summary and the words read from the document with it. */
export function takeDescription(record: DocRecord, line: DocLine): void {
  if (line.summary === undefined || record.summary !== undefined) return;
  record.summary = line.summary;
  record.keywords = line.keywords ?? [];
  if (line.stated) record.stated = line.stated;
  delete record.undescribed;
}

/** A failed relation read does not replace the last successful proposal. */
export function takeRelations(record: DocRecord, line: DocLine): void {
  if (line.relations) {
    if (line.relationRound !== undefined) record.relationRound = line.relationRound;
    record.relations = line.relations;
    if (line.relations.comparison?.revised !== null) delete record.relationRound;
    delete record.relationAttempt;
  } else if (line.relationTried !== undefined && (!record.relations || record.relations.comparison?.revised === null)
    && line.relationTried >= (record.relationAttempt?.tries ?? 0)) {
    record.relationAttempt = { tries: line.relationTried, at: line.at };
  }
}

/** #1661: A failed send is one more in a row; a send that went through ends the row. */
export function takeSend(record: DocRecord, line: DocLine): void {
  if (line.sentOk) delete record.failedSends;
  if (line.failedSend) {
    record.failedSends = { ...line.failedSend, tries: (record.failedSends?.tries ?? 0) + 1, at: line.at };
  }
}

/**
 * #1661: A document is unreadable once the service has rejected its sends `limits.describeTries` times in a row. A
 * document with no local text is never unreadable for that reason.
 */
export function unreadableMark(record: DocRecord): Omit<SendFailure, 'tries'> | undefined {
  const failed = record.failedSends;
  if (!failed || failed.tries < control.limits.describeTries) return undefined;
  const { at, error, service } = failed;
  return { at, error, service };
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
