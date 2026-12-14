/** The conversations an adapter keeps in memory, shared by the adapters that hold them (#2275). */

/**
 * The kept conversation a call carries on, or a new one that is not kept yet: an adapter keeps it once its first
 * turn is whole. One the service no longer holds is `gone`, and the app carries on in a new one told the earlier chat.
 */
export function openTalk<T>(
  talks: Map<string, T>,
  wanted: string | undefined,
  service: string,
  fresh: () => T,
  newId: () => string,
): { id: string; talk: T } {
  const kept = wanted ? talks.get(wanted) : undefined;
  if (wanted && !kept) throw Object.assign(new Error(`${service} no longer has this conversation`), { code: 'gone' });
  return wanted && kept ? { id: wanted, talk: kept } : { id: newId(), talk: fresh() };
}
