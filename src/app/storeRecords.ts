import type { z } from 'zod';
import { Deal, Finding, Member, Operation, Question, Tombstone } from '../domain/model';
import { FamilyLink } from '../domain/familyLink';
import { Item, ListRecord } from '../domain/checklist';
import { fingerprint, sameContent } from '../domain/versions';
import type { Version } from '../ports';
import type { Plan } from './command';
import type { DeletedCopy, ShownNote } from './commands/keptVersions';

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

/** the schema a stored record of each kind is read through; null for a kind the window does not read */
const recordSchemas = new Map<string, z.ZodType>([
  ['deal', Deal], ['question', Question], ['finding', Finding], ['tombstone', Tombstone],
  ['op', Operation], ['item', Item], ['firmList', ListRecord], ['member', Member],
  ['familyLink', FamilyLink],
]);

export const schemaOfKind = (kind: string) => recordSchemas.get(kind) ?? null;

/**
 * A deletion note as a window shows it. Two PCs that deleted different words wrote two notes: the first is shown,
 * with the PC it came from, and each other note whose copy says something else rides along as a copy, so the Deleted
 * list shows both and Restore of either keeps the other.
 */
export function noteWithCopies(t: Tombstone, versions: Version[] | undefined): ShownNote {
  const notes = (versions ?? []).filter((v) => !v.deleted && v.data && typeof v.data === 'object');
  if (notes.length < 2) return t;
  const copies: DeletedCopy[] = [];
  for (const v of notes.slice(1)) {
    const n = v.data as Tombstone;
    if ([t.snapshot, ...copies.map((c) => c.snapshot)].some((x) => sameContent(x, n.snapshot))) continue;
    copies.push({ ver: v.id, from: v.from, actor: n.actor, at: n.at, snapshot: n.snapshot });
  }
  return copies.length ? { ...t, from: notes[0].from, copies } : t;
}
