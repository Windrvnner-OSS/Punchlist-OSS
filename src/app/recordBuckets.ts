import type { RecordConflict, State } from './state';

type BucketField = 'deals' | 'questions' | 'findings' | 'tombstones' | 'items' | 'firmList' | 'members' | 'familyLinks';

/** The state field for each record kind the window keeps. */
export function bucketKey(kind: string): BucketField | null {
  switch (kind) {
    case 'deal': return 'deals';
    case 'question': return 'questions';
    case 'finding': return 'findings';
    case 'tombstone': return 'tombstones';
    case 'item': return 'items';
    case 'familyLink': return 'familyLinks';
    case 'firmList': return 'firmList';
    case 'member': return 'members';
    default: return null;
  }
}

/** The window's records of one kind, by id, or null for a kind it does not keep (the journal, history). */
export function bucketOf(
  s: Pick<State, BucketField>, kind: string,
): Record<string, any> | null {
  const key = bucketKey(kind);
  return key ? s[key] : null;
}

export type ConflictBuckets = Pick<State, 'conflicts' | 'familyLinkConflicts'>;

export function conflictFor(state: ConflictBuckets, id: string): RecordConflict | undefined {
  return state.familyLinkConflicts[id] ?? state.conflicts[id];
}

export function putConflict(state: ConflictBuckets, conflict: RecordConflict): void {
  if (conflict.kind === 'familyLink') state.familyLinkConflicts[conflict.id] = conflict;
  else state.conflicts[conflict.id] = conflict;
}

export function clearConflict(state: ConflictBuckets, id: string): void {
  delete state.familyLinkConflicts[id];
  delete state.conflicts[id];
}
