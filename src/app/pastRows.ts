/**
 * The row the past conversations list ends on, from whether each row fits whole in the room: the last whole row.
 * Null when every row fits (nothing to trim) and when none does (nothing to end on).
 */
export function lastWholeRowIndex(whole: readonly boolean[]): number | null {
  if (whole.every(Boolean)) return null;
  const index = whole.lastIndexOf(true);
  return index < 0 ? null : index;
}
