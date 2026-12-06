/** `items` is a recheck of chosen checklist items only: a part of a check, never the check of everything. */
export type RoundKind = 'first' | 'quick' | 'deep' | 'rest' | 'items';

/** Whether a round of this kind checks everything on the deal, so that it can stand as the deal's latest check. */
export const coversEverything = (kind: RoundKind): kind is 'quick' | 'deep' => kind === 'quick' || kind === 'deep';

/**
 * What requests a round can fulfill. Every manual round covers what the last round left out. A recheck of chosen
 * items fulfills no request, the first pass's included, and no round but its own serves it: the chosen items differ.
 */
export function serves(have: RoundKind, want: RoundKind): boolean {
  if (want === 'first') return have !== 'items';
  if (want === 'items' || have === 'items') return false;
  if (want === 'quick') return have === 'quick' || have === 'deep';
  if (want === 'deep') return have === 'deep';
  return want === 'rest' && have !== 'first';
}
