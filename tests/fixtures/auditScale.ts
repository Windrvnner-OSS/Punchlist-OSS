/** The shared deal-scale fixture size for audit regressions. */
export function auditScale<T>(make: (index: number) => T): T[] {
  return Array.from({ length: 2400 }, (_, index) => make(index));
}
