/** Fit whole entries in order, reserving the space used by the count of those left out. */
export function fitCountedEntries<T>(
  entries: readonly T[], room: number, cost: (entry: T) => number, notice: (count: number) => string,
): { shown: T[]; omitted: string } {
  let reserve = 0;
  for (;;) {
    let left = room - reserve;
    const shown = entries.filter((entry) => {
      const size = cost(entry);
      if (size > left) return false;
      left -= size;
      return true;
    });
    const count = entries.length - shown.length;
    const omitted = count ? notice(count) : '';
    if (omitted.length <= reserve) return { shown, omitted };
    reserve = omitted.length;
  }
}
