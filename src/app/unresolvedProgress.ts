import type { SearchProgress } from './searchUnresolved';
import type { Store } from './store';

type SearchCount = { total: number; remaining: number };
const searches = new WeakMap<Store, Map<string, SearchCount>>();

export function unresolvedProgress(store: Store, dealId: string): SearchCount | null {
  return searches.get(store)?.get(dealId) ?? null;
}

/** Expose the latest running preview's count on deal status without writing any records (#1961). */
export async function reportUnresolvedProgress<T>(
  store: Store, dealId: string, signal: AbortSignal | undefined, run: (progress: SearchProgress) => Promise<T>,
): Promise<T> {
  const deals = searches.get(store) ?? new Map<string, SearchCount>();
  searches.set(store, deals);
  const entry = { total: 0, remaining: 0 };
  deals.set(dealId, entry);
  let started = false;
  const count = (remaining: number) => {
    if (!started) entry.total = remaining;
    started = true;
    entry.remaining = remaining;
  };
  try {
    return await run({ count, signal: signal ?? new AbortController().signal });
  } finally {
    if (deals.get(dealId) === entry) deals.delete(dealId);
  }
}
