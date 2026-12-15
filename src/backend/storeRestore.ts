/** Helpers of the store keeper's recovery of a lost file (#411). */
import { noted } from '../ports/errorNotes';
import { issuedFile } from './issuedFiles';
import { withSource, type SourceRecord } from './sourceRecord';

/** the ids of a call the store no longer lists that its job was given, one entry for each document stored */
export function lostByKey(fileIds: readonly string[], listed: ReadonlySet<string>) {
  const lost = new Map<string, { key: string; ids: string[]; sources: SourceRecord[] }>();
  for (const id of new Set(fileIds)) {
    const issued = listed.has(id) ? undefined : issuedFile(id);
    if (!issued) continue;
    const held = lost.get(issued.key) ?? { key: issued.key, ids: [], sources: [] };
    held.ids.push(id);
    held.sources = issued.sources.reduce((all, source) => withSource(all, source), held.sources);
    lost.set(issued.key, held);
  }
  return lost.values();
}

/** at least one source is still in its deal; a failed check of another source is noted, all are thrown if none is */
export async function somePresent(
  present: ((source: SourceRecord) => Promise<void>) | undefined, sources: readonly SourceRecord[],
): Promise<void> {
  if (!present || !sources.length) return;
  const gone: unknown[] = [];
  for (const source of sources) {
    try {
      await present(source);
      for (const earlier of gone) noted(earlier, 'a source of a file that is still listed is no longer present');
      return;
    } catch (error) {
      gone.push(error);
    }
  }
  throw gone.length === 1 ? gone[0] : new AggregateError(gone, 'No source of the file is present');
}
