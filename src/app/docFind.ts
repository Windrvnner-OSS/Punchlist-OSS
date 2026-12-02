// Find in a source document: every page's text items are searched for the typed words, ignoring case, as a native
// viewer's find does. Items are joined as they are, so a match does not run across a line end.
import { itemStarts, locateItem, type QuoteRange } from './quoteMark';

/** One match: the page and where it sits in that page's text items. */
export type FindMatch = { page: number } & QuoteRange;

/** Times a page that fails to read is read again before the search gives up on it. */
const READ_RETRIES = 2;

/**
 * Every occurrence of `query` in the page's text items, in order, never overlapping; none for a blank query. Case is
 * ignored, as in a native viewer's find (docs/decisions.md).
 */
export function findInItems(items: string[], query: string): QuoteRange[] {
  if (!query.trim()) return [];
  const starts = itemStarts(items);
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const found: QuoteRange[] = [];
  for (const match of items.join('').matchAll(pattern)) {
    const from = locateItem(starts, match.index);
    const to = locateItem(starts, match.index + match[0].length - 1);
    found.push({ fromItem: from.item, fromAt: from.offset, toItem: to.item, toAt: to.offset + 1 });
  }
  return found;
}

/**
 * Reads one page, again after a failure; the last failure is thrown (a failed read is never taken for no text). A
 * stale search stops at once, since reading again would reopen a document the person has left.
 */
async function readWithRetry(read: (page: number) => Promise<string[]>, page: number, stale: () => boolean):
  Promise<string[] | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read(page);
    } catch (error) {
      if (stale()) return null;
      if (attempt >= READ_RETRIES) throw error;
    }
  }
}

/**
 * Every match in pages 1 to `pageCount`, in page order. Null when `stale()` turns true (the typing, the document, or
 * reading mode changed), so an old search never shows.
 */
export async function findInDocument(read: (page: number) => Promise<string[]>, pageCount: number, query: string,
  stale: () => boolean): Promise<FindMatch[] | null> {
  const matches: FindMatch[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    if (stale()) return null;
    const items = await readWithRetry(read, page, stale);
    if (!items || stale()) return null;
    for (const range of findInItems(items, query)) matches.push({ page, ...range });
  }
  return matches;
}

/** The match after (1) or before (-1) match `at`, wrapping round; the first or last when there is none yet. */
export function stepMatch(count: number, at: number | null, direction: 1 | -1): number | null {
  if (count === 0) return null;
  if (at === null) return direction === 1 ? 0 : count - 1;
  return (at + direction + count) % count;
}

/** The matches on `page` and which of them is match `at` of the whole document (null when it is on another page). */
export function matchesOnPage(matches: FindMatch[], page: number | null, at: number | null):
  { ranges: QuoteRange[]; now: number | null } {
  if (page === null) return { ranges: [], now: null };
  const ranges = matches.filter((match) => match.page === page);
  const current = at === null ? undefined : matches[at];
  return { ranges, now: current?.page === page ? ranges.indexOf(current) : null };
}

/** The first match on or after `page`, else the first of the document; null when there are none. */
export function firstFrom(matches: FindMatch[], page: number): number | null {
  if (matches.length === 0) return null;
  const at = matches.findIndex((match) => match.page >= page);
  return at < 0 ? 0 : at;
}

/** A reader that keeps each page it has read, so retyping a query only matches again; a failed read is not kept. */
export function cachedPages(read: (page: number) => Promise<string[]>): (page: number) => Promise<string[]> {
  const kept = new Map<number, string[]>();
  return async (page) => {
    const have = kept.get(page);
    if (have) return have;
    const items = await read(page);
    kept.set(page, items);
    return items;
  };
}

/**
 * What to mark on a page: the current match, and the other matches. `hasText` says whether an item has its text on
 * screen; a match whose first or last item has not is left out.
 */
export function markable(found: { ranges: QuoteRange[]; now: number | null }, hasText: (item: number) => boolean):
  { others: QuoteRange[]; current: QuoteRange | null } {
  const shown = found.ranges.map((range, i) => ({ range, i, ok: hasText(range.fromItem) && hasText(range.toItem) }));
  const current = shown.find((entry) => entry.i === found.now && entry.ok);
  const others = shown.filter((entry) => entry.ok && entry.i !== found.now);
  return { others: others.map((entry) => entry.range), current: current?.range ?? null };
}

/** The document find is searching: its identity (the same for each citation of it), url and page count. */
export type HeldDocument = { docId: string; url: string; pageCount: number };

/**
 * The document to search, given the one held and what the panel shows now. A citation of the same document that is
 * still loading shows no url or page count, which is not a new document: the held one stays, and with it the matches
 * and the current match. Another document replaces it at once, so its search stops; while its url or page count is
 * not yet known, nothing is searched.
 */
export function heldDocument(held: HeldDocument | null, docId: string, url: string | null, pageCount: number | null):
  HeldDocument | null {
  const same = held?.docId === docId ? held : null;
  if (url && pageCount) return { docId, url, pageCount };
  return url && same?.url !== url ? null : same;
}
