import type { z } from 'zod';
import { CLASH_KINDS, Deal, Finding, Member, Operation, Question, Tombstone, type RecordKind } from '../domain/model';
import { FamilyLink } from '../domain/familyLink';
import { Item, ListRecord } from '../domain/checklist';
import { fingerprint, firstReadableVersionData, sameContent } from '../domain/versions';
import type { Loaded, Version } from '../ports';
import type { Plan } from './command';
import type { DeletedCopy, ShownNote } from './commands/keptVersions';
import type { RecordConflict } from './state';

/**
 * The records an operation wrote or removed, as they were right after it, keyed by kind and ID.
 * The journal's own records are excluded. Undo refuses kinds it cannot check.
 */
const NOT_KEPT = new Set(['op', 'audit']);
export function resultsOf(plan: Plan, revs: Record<string, number>): NonNullable<Operation['results']> {
  const out: NonNullable<Operation['results']> = {};
  for (const r of plan.removes ?? []) if (!NOT_KEPT.has(r.kind)) out[`${r.kind}/${r.id}`] = null;
  for (const u of plan.upserts) {
    if (NOT_KEPT.has(u.kind)) continue;
    const rec = u.record as { id: string; updatedAt?: unknown; at?: unknown };
    const at = u.kind === 'tombstone' ? rec.at : rec.updatedAt;
    out[`${u.kind}/${rec.id}`] = {
      ...(typeof revs[rec.id] === 'number' ? { rev: revs[rec.id] } : {}),
      ...(typeof at === 'string' ? { at } : {}),
      ...(u.kind === 'tombstone' ? { sig: fingerprint(rec) } : {}),
    };
  }
  return out;
}

/** the schema a stored record of each kind is read through; null for a kind the Store does not read */
const recordSchemas = new Map<string, z.ZodType>([
  ['deal', Deal], ['question', Question], ['finding', Finding], ['tombstone', Tombstone],
  ['op', Operation], ['item', Item], ['firmList', ListRecord], ['member', Member],
  ['familyLink', FamilyLink],
]);

export const schemaOfKind = (kind: string) => recordSchemas.get(kind) ?? null;

/** Read the unchosen versions through the record's own schema, keeping unreadable versions marked. */
/**
 * One version of a clashing record as the schema reads it: its data, or the schema's issues when it cannot be
 * read. A deleted version is read from the copy its deletion note holds (#2039).
 */
export function versionRead(
  schema: z.ZodType, rev: number, version: Version,
): { data: unknown; error?: unknown } {
  const stored = version.data ?? (version.deleted ? version.held : undefined);
  if (!stored || typeof stored !== 'object') return { data: null, error: 'no data' };
  const parsed = schema.safeParse({ ...stored, rev });
  return parsed.success ? { data: parsed.data } : { data: null, error: parsed.error };
}

export function conflictOf(
  kind: RecordKind, id: string, rev: number, versions: Version[] | undefined,
): RecordConflict | null {
  if (!versions || versions.length < 2 || !(CLASH_KINDS as readonly string[]).includes(kind)) return null;
  const schema = schemaOfKind(kind)!;
  const read = versions.map(({ data: raw, ...metadata }) => {
    const data = versionRead(schema, rev, {
      ...metadata, data: raw,
    }).data as RecordConflict['versions'][number]['data'];
    return { ...metadata, data, raw };
  });
  const first = firstReadableVersionData(read) as { dealId?: string } | null;
  return {
    kind: kind as RecordConflict['kind'], id, dealId: kind === 'deal' ? id : first?.dealId ?? '', versions: read,
  };
}

export function shownLoadedRecord(
  kind: RecordKind, record: unknown, loaded: Loaded, shownQuestion: (question: Question) => Question,
) {
  if (kind === 'question') return shownQuestion(record as Question);
  // #1928: A lone deletion note needs its writer PC to keep its origin when Undo rewrites it.
  if (kind === 'tombstone') return noteWithCopies(record as Tombstone, loaded.conflict, loaded.tombstoneFrom);
  return record;
}

/**
 * A deletion note as a Store shows it. Two PCs that deleted different words wrote two notes: the first is shown,
 * with the PC it came from, and each other note whose copy says something else rides along as a copy, so the Deleted
 * list shows both and Restore of either keeps the other.
 */
export function noteWithCopies(t: Tombstone, versions: Version[] | undefined, writer?: string): ShownNote {
  const notes = (versions ?? []).filter((v) => !v.deleted && v.data && typeof v.data === 'object');
  const copies: DeletedCopy[] = [];
  for (const v of notes.slice(1)) {
    const n = v.data as Tombstone;
    if ([t.snapshot, ...copies.map((c) => c.snapshot)].some((x) => sameContent(x, n.snapshot))) continue;
    copies.push({ ver: v.id, from: noteSource(n) ?? v.from, actor: n.actor, at: n.at, snapshot: n.snapshot });
  }
  if (copies.length) return { ...t, from: noteSource(t) ?? notes[0].from, copies };
  const sourcePc = writer ?? notes[0]?.from;
  return sourcePc && noteSource(t) === undefined ? { ...t, sourcePc } : t;
}

/** #1928: Undo can rewrite a note on another PC without changing where the deletion happened. */
function noteSource(note: Tombstone): string | undefined {
  return typeof note.from === 'string' ? note.from : undefined;
}
