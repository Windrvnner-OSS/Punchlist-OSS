/** Paging of a ranked list, shared by the backend's searches and the app (#1102, #1091). */

/** one page of a ranking: its items, its number (from 1), how many pages there are, and how many items in all */
export interface Page<T> { items: T[]; page: number; pages: number; total: number }

/**
 * page `page` (from 1) of a ranking: at most `size` records, and only as many of them as fit in `bytes` UTF-8 bytes of
 * their `line`s, as a folder read lists what fits (agentFolder.ts `boundedFindings`, #1091, #480); the rest go on the
 * next pages.
 * A record longer than that has a page of its own, whole. A page past the last has no items.
 */
export function pageOfList<T>(ranked: T[], page: number, size: number, bytes: number, line: (x: T) => string): Page<T> {
  if (bytes === Infinity && Number.isInteger(size) && size > 0) {
    const offset = (page - 1) * size;
    const items = Number.isInteger(page) && page >= 1 ? ranked.slice(offset, offset + size) : [];
    return { items, page, pages: Math.ceil(ranked.length / size), total: ranked.length };
  }
  const pages = cutPages(ranked, size, bytes, line);
  return { items: pages[page - 1] ?? [], page, pages: pages.length, total: ranked.length };
}

/** a ranking cut into pages in its order: a page ends at `size` records or before the record that would pass `bytes` */
function cutPages<T>(ranked: T[], size: number, bytes: number, line: (x: T) => string): T[][] {
  const encoder = new TextEncoder();
  const pages: T[][] = [];
  let used = 0;
  for (const x of ranked) {
    const length = encoder.encode(line(x)).byteLength + 1;
    const current = pages.at(-1);
    if (current && current.length < size && used + length <= bytes) {
      current.push(x);
      used += length;
    } else {
      pages.push([x]);
      used = length;
    }
  }
  return pages;
}
