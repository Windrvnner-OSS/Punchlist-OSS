/**
 * The optional stale-edit check a caller can add to a write (#1739): `base` is the `rev` a read returned for the
 * record being edited. The edit is refused as changed elsewhere when the record has been written since, as the
 * window's edit is. Left out, the last write wins. One refusal text names the fix for every misuse.
 */
import { fail, invalid, ok, type Result } from '../domain/result';
import { changedElsewhere } from './changedElsewhere';
import type { CatalogEntry } from './catalog';
import type { State } from './state';
import type { Store } from './store';

export const BASE_FIX = 'base is the rev a read returned for the one record being edited: leave it out, or pass it '
  + 'on a plain edit of an existing record';

/** A confirming command or an action has no single edit to compare, so it refuses a base rather than ignore it. */
export function acceptsBase(entry: Pick<CatalogEntry, 'kind' | 'name' | 'confirms'>): boolean {
  return entry.kind === 'command' && !entry.confirms && entry.name !== 'ResolveConflict';
}

const refuseBase = () => fail(invalid(BASE_FIX, { base: BASE_FIX }));

/** A caller's base: a revision number on a command that can compare it, or nothing. */
export function parseBase(entry: Parameters<typeof acceptsBase>[0], raw: unknown): Result<number | undefined> {
  if (raw === undefined) return ok(undefined);
  const wellFormed = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0;
  return wellFormed && acceptsBase(entry) ? ok(raw) : refuseBase();
}

/** The current revision of the record with this id, whichever kind it is. */
function revOf(state: State, id: string): number | undefined {
  for (const records of [state.questions, state.findings, state.items, state.deals] as Record<string, { rev: number }>[]) {
    if (Object.hasOwn(records, id)) return records[id].rev;
  }
}

/**
 * Run inside the record queue, right before planning: the edited record is the command's first target that is not a
 * numbering reservation, and it must still be at the revision the caller read.
 */
export function staleBaseAdmission(
  store: Store, entry: { targets(state: State, input: never): string[] }, input: unknown, base: number,
): () => Result<never> | undefined {
  return () => {
    const state = store.get();
    const target = entry.targets(state, input as never).find((id) => !id.startsWith('numbers:'));
    const rev = target === undefined ? undefined : revOf(state, target);
    if (rev === undefined) return refuseBase();
    if (rev !== base) return fail(changedElsewhere('conflict'));
  };
}
