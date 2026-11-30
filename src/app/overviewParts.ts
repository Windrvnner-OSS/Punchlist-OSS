/** The parts of an overview bar that are shown: those with a count. A part with none has no stretch of the bar. */
export function shownParts<Part extends { n: number }>(parts: readonly Part[]): Part[] {
  return parts.filter((part) => part.n > 0);
}

/** What a shown part is made of, as words with a count: the sub-counts above zero. */
export function shownSubParts<Sub extends readonly [string, number, ...unknown[]]>(
  subs: readonly Sub[] | undefined,
): Sub[] {
  return (subs ?? []).filter(([, count]) => count > 0);
}
