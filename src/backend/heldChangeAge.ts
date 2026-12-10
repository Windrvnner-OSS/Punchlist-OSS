const STUCK_AFTER = 24 * 60 * 60_000;
const SETTLE_FIRST = 15 * 60_000;

/** Wait for sync even if the writing PC's timestamp already makes the change look old. */
export function heldChangeExpired(writtenAt: string, firstSeen: number, now: number): boolean {
  return now - Date.parse(writtenAt) >= STUCK_AFTER && now - firstSeen >= SETTLE_FIRST;
}
