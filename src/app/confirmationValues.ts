// #1739: Confirmation observations contain record data and maps of observed revisions.
export function sameConfirmationValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
    return [...left].every(([key, value]) => right.has(key) && sameConfirmationValue(value, right.get(key)));
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && left.length !== (right as unknown[]).length) return false;
  const keys = Object.keys(left);
  const first = left as Record<string, unknown>;
  const second = right as Record<string, unknown>;
  return keys.length === Object.keys(right).length && keys.every((key) =>
    Object.hasOwn(second, key) && sameConfirmationValue(first[key], second[key]));
}
