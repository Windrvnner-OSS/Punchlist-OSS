/** Far past any clock time (the largest Date is 8.64e15), leaving room for the next order to be one more (#2466). */
export const MAX_ORDER = 1e15;

type OrderedLine = { order?: number; at?: string; pc: string };

/** A conversation counter is not a timestamp. Invalid counters cannot advance the stream. */
export function validConversationOrder(order: number): boolean {
  return Number.isSafeInteger(order) && order >= 0;
}

export function journalOrder(line: OrderedLine): number {
  const order = line.order ?? Date.parse(line.at ?? '');
  // Keep undated observations in replay without letting them invalidate the journal watermark (#1933).
  return Number.isFinite(order) ? order : -Infinity;
}

export function compareLines(first: OrderedLine, second: OrderedLine): number {
  const firstOrder = journalOrder(first);
  const secondOrder = journalOrder(second);
  if (firstOrder !== secondOrder) return firstOrder < secondOrder ? -1 : 1;
  return first.pc < second.pc ? -1 : first.pc > second.pc ? 1 : 0;
}
