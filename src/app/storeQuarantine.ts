import { noted } from '../ports/errorNotes';
import type { RecordKind } from '../domain/model';
import type { Loaded } from '../ports';
import { schemaOfKind, versionRead } from './storeRecords';

/** A stored record that could not be read is skipped and noted with its kind, id and revision (#2039). */
export function noteQuarantined(kind: RecordKind, id: string, rev: number, error: unknown): void {
  noted(error, `quarantining a stored ${kind} record ${id} (revision ${rev})`);
}

/**
 * A record in a version clash with no readable version shows nothing; each version's schema issues are noted so
 * the reason is kept. Nothing is written back (#2039).
 */
export function noteUnreadableVersions(kind: RecordKind, loaded: Loaded): void {
  const schema = schemaOfKind(kind);
  if (!schema) return;
  for (const version of loaded.conflict ?? []) {
    const { error } = versionRead(schema, loaded.rev, version);
    if (error === undefined) continue;
    noted(error, `quarantining ${kind} record ${loaded.id} (revision ${loaded.rev}) version ${version.id}`);
  }
}
