export type RoundKind = 'first' | 'quick' | 'deep' | 'rest';

/** What requests a round can fulfill. Every manual round covers what the last round left out. */
export function serves(have: RoundKind, want: RoundKind): boolean {
  if (want === 'first') return true;
  if (want === 'quick') return have === 'quick' || have === 'deep';
  if (want === 'deep') return have === 'deep';
  return want === 'rest' && have !== 'first';
}
