/** Fold without turning a data-sized collection into call arguments. */
export function maxOf<T>(items: Iterable<T>, measure: (item: T) => number, initial = -Infinity): number {
  let maximum = initial;
  for (const item of items) maximum = Math.max(maximum, measure(item));
  return maximum;
}
