/**
 * `size` of the items, spread evenly through the list in its order: all of them when there are no more than `size`.
 * The same list gives the same ones on every PC.
 */
export function evenSample<T>(items: T[], size: number): T[] {
  if (items.length <= size) return items;
  return Array.from({ length: size }, (_, i) => items[Math.floor((i * items.length) / size)]);
}
