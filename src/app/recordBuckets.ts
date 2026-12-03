import type { State } from './state';

type BucketField = 'deals' | 'questions' | 'findings' | 'tombstones' | 'items' | 'firmList' | 'members';

/** The state field for each record kind the window keeps. */
export function bucketKey(kind: string): BucketField | null {
  switch (kind) {
    case 'deal': return 'deals';
    case 'question': return 'questions';
    case 'finding': return 'findings';
    case 'tombstone': return 'tombstones';
    case 'item': return 'items';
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
