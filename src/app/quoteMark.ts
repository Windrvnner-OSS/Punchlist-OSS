// Marking a cited quote on a source page: the quote is marked only when it occurs exactly once in the page's text.
// Matching is exact (no case folding, no spacing changes); anything else leaves the page unmarked.

/** Where a quote sits in a page's text items: the first and last item it touches, and offsets inside them. */
export interface QuoteRange { fromItem: number; fromAt: number; toItem: number; toAt: number }

/**
 * The text of a page's items as PDF.js gives it: a line's last item ends with a line break, and marked-content
 * markers carry no text.
 */
export function itemStrings(items: { str?: string; hasEOL?: boolean }[]): string[] {
  return items.flatMap((item) => (typeof item.str === 'string' ? [item.str + (item.hasEOL ? '\n' : '')] : []));
}

/** Where each item starts in the joined text of `items`. */
export function itemStarts(items: string[]): number[] {
  const starts: number[] = [];
  let sum = 0;
  for (const item of items) {
    starts.push(sum);
    sum += item.length;
  }
  return starts;
}

/** The item holding character `at` of the joined text (the last one starting at or before it), and the offset. */
export function locateItem(starts: number[], at: number): { item: number; offset: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle] > at) high = middle - 1;
    else low = middle;
  }
  return { item: low, offset: at - starts[low] };
}

/**
 * The range of `quote` in the page's text items (joined as they are), or null when the quote is blank or does not
 * occur exactly once. Occurrences may overlap: "aa" occurs twice in "aaa".
 */
export function findQuoteInItems(items: string[], quote: string): QuoteRange | null {
  if (!quote.trim()) return null;
  const text = items.join('');
  const first = text.indexOf(quote);
  if (first < 0 || text.indexOf(quote, first + 1) >= 0) return null;
  const starts = itemStarts(items);
  const from = locateItem(starts, first);
  const to = locateItem(starts, first + quote.length - 1);
  return { fromItem: from.item, fromAt: from.offset, toItem: to.item, toAt: to.offset + 1 };
}
