import type { z } from 'zod';
import type { RecordKind } from '../domain/model';
import type { Version } from '../ports';
import { noted } from '../ports/errorNotes';
import type { RecordConflict } from './state';

type ConflictVersion = RecordConflict['versions'][number];

/** Read held deletions and live versions through the same record schema (#2039). */
export function readConflictVersions(
  schema: z.ZodType, kind: RecordKind, id: string, rev: number, versions: Version[],
): ConflictVersion[] {
  const reads = versions.map((version) => readConflictVersion(schema, rev, version));
  const unreadable = reads.every(({ parsed }) => !parsed?.success);
  return reads.map(({ parsed, version }) => {
    if (parsed?.success) return version;
    // A version without data is expected when a deletion has no snapshot. Note it if nothing can be shown.
    if (parsed || unreadable) {
      const context = `quarantining ${kind} record ${id} (revision ${rev}) version ${version.id}`;
      noted(parsed ? parsed.error : 'no data', context);
    }
    return version;
  });
}

function readConflictVersion(schema: z.ZodType, rev: number, version: Version) {
  const { data: raw, ...metadata } = version;
  const stored = raw ?? (version.deleted ? version.held : undefined);
  const parsed = stored && typeof stored === 'object' ? schema.safeParse({ ...stored, rev }) : null;
  const data = parsed?.success ? (parsed.data as ConflictVersion['data']) : null;
  return { parsed, version: { ...metadata, data, raw } };
}
