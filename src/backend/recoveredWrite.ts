/** Late saves and deletes cannot replace work a person did in a recovered copy. */
import { changedOnto, changedValues, removedFields } from '../domain/recovered';
import { fail, ok, type Failure, type Result } from '../domain/result';
import type { Loaded, Write } from '../ports';
import type { Combined } from './changeLog';
import type { Ver } from './changeLines';

interface RecoveryGuard {
  originalId: string;
  had?: unknown;
  wrote?: unknown;
  deleting?: true;
  forwardedDeletion?: (version: Ver) => boolean;
  heads: Ver[];
  version: (id: string) => Ver | undefined;
}

/** Timestamps change with any edit; the other changed fields retain their normal business meaning. */
const businessKeys = (values: Record<string, unknown>) => Object.keys(values).filter((field) => field !== 'updatedAt');

/** Both directions include optional fields removed by the edit, even after JSON persistence drops their keys. */
const changedFields = (before: unknown, after: unknown) => new Set([
  ...businessKeys(changedValues(before, after)),
  ...businessKeys(changedValues(after, before)),
]);

function directEditTouches(
  current: Ver, parent: Ver, guard: RecoveryGuard, fields: ReadonlySet<string> | null,
): boolean {
  if (current.recoveredFrom === guard.originalId || (current.del && guard.forwardedDeletion?.(current))) return false;
  return [...changedFields(parent.data, current.data)].some((field) => fields === null || fields.has(field));
}

/**
 * A forwarded save may follow another forwarded save of the same field. Only changes made directly in the copy stop it.
 * Inspect each version edge so a direct edit followed by putting the old value back still counts as changed.
 * Older versions have no routing marker: a postcreation change then conservatively counts as a direct edit.
 */
export function recoveredWriteClashes(guard: RecoveryGuard): boolean {
  // A deletion affects every business field, including edits later put back as they were. A save touches the fields it
  // changed and the ones it removed (#664).
  const fields = guard.deleting ? null : changedFields(guard.had, guard.wrote);
  if (fields && !fields.size) return false;
  const pending = [...guard.heads];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current.ver)) continue;
    seen.add(current.ver);
    for (const id of current.base) {
      const parent = guard.version(id);
      if (!parent) return true;
      pending.push(parent);
      if (directEditTouches(current, parent, guard, fields)) return true;
    }
  }
  return false;
}

type CopyView = Pick<Combined, 'known' | 'lastHad' | 'state' | 'version'>;

/** Rebase only fields that no direct edit in the copy has touched, including changes later reverted. */
export function copyWrite(
  view: CopyView, write: Write, to: string, now: Loaded | null | undefined, ids: Map<string, string>,
  reopened: boolean, refused: () => Failure,
): Result<Write> {
  if ((!now && view.known(write.kind, to)) || now?.conflict || write.resolves || write.beside || reopened) {
    return fail(refused());
  }
  const before = view.lastHad(write.kind, write.id)[0]?.data;
  if (removesUnseen(view, write, before)) return fail(refused());
  const heads = view.state(write.kind, to).tips.map((id) => view.version(id)!);
  if (recoveredWriteClashes({
    originalId: write.id, had: before, wrote: write.data, heads, version: (id) => view.version(id),
  })) return fail(refused());
  return ok({
    kind: write.kind, id: to, data: changedOnto(before, write.data, now?.envelope.data, ids), expectedRev: 'any',
  });
}

/** A save that leaves out a field which arrived after the edit was prepared cannot remove that field (#664). */
function removesUnseen(view: CopyView, write: Write, before: unknown): boolean {
  if (typeof write.expectedRev !== 'number') return false;
  const stale = write.expectedRev !== view.state(write.kind, write.id, true).rev;
  return stale && removedFields(before, write.data).length > 0;
}
