import { noted } from '../ports/errorNotes';

/** Note a failed cache entry once, and evict it only if it has not been replaced. */
export function evictRejected<K, T>(entries: Map<K, Promise<T>>, key: K, entry: Promise<T>, what: string): void {
  entry.catch((error) => {
    if (entries.get(key) === entry) entries.delete(key);
    noted(error, what);
  });
}
