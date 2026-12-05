/**
 * The optional stale-edit check a caller can add to a write (#1739): `base` is the `rev` a read returned for the
 * record being edited. The edit is refused as changed elsewhere when the record has been written since, as the
 * window's edit is. Left out, the last write wins. Only an edit that names its one record in its input takes a base;
 * every other command refuses it with the fix, rather than ignore it.
 */
import { fail, invalid, ok, type Result } from '../domain/result';
import { changedElsewhere } from './changedElsewhere';
import type { State } from './state';
import type { Store } from './store';

type Edited = { records: 'questions' | 'findings'; field: 'questionId' | 'findingId' };

// EditFinding is left out: its input already carries the finding as the edit began and writes only changed fields.
const EDITED: Readonly<Record<string, Edited>> = {
  EditQuestionField: { records: 'questions', field: 'questionId' },
  SetQuestionStatus: { records: 'questions', field: 'questionId' },
  SetResponse: { records: 'questions', field: 'questionId' },
  RenumberQuestion: { records: 'questions', field: 'questionId' },
  SetFindingStatus: { records: 'findings', field: 'findingId' },
  ReviewFinding: { records: 'findings', field: 'findingId' },
};

export const BASE_FIX = `base is the rev a read returned for the record being edited: leave it out, or use it on ${
  Object.keys(EDITED).join(', ')}`;

export const acceptsBase = (name: string): boolean => Object.hasOwn(EDITED, name);

const refuseBase = () => fail(invalid(BASE_FIX, { base: BASE_FIX }));

/** A caller's base: a revision number on a command that can compare it, or nothing. */
export function parseBase(name: string, raw: unknown): Result<number | undefined> {
  if (raw === undefined) return ok(undefined);
  const wellFormed = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0;
  return wellFormed && acceptsBase(name) ? ok(raw) : refuseBase();
}

function editedRev(state: State, name: string, input: unknown): number | undefined {
  const { records, field } = EDITED[name];
  const id = (input as Record<string, unknown>)[field];
  const held = state[records] as Record<string, { rev: number }>;
  return typeof id === 'string' && Object.hasOwn(held, id) ? held[id].rev : undefined;
}

/**
 * Run inside the record queue, right before planning, so a write queued behind another sees that write's revision.
 * A record that is not there is left to the command's own not-found refusal.
 */
export function staleBaseAdmission(
  store: Store, name: string, input: unknown, base: number,
): () => Result<never> | undefined {
  return () => {
    const rev = editedRev(store.get(), name, input);
    if (rev !== undefined && rev !== base) return fail(changedElsewhere('conflict'));
  };
}
