import { control } from '../control';

const STUCK_AFTER = 24 * 60 * 60_000;

/** Wait for sync even if the writing PC's timestamp already makes the change look old. */
export function heldChangeExpired(writtenAt: string, firstSeen: number, now: number): boolean {
  // A slow writing PC can make the change old enough after the settle alone. It still becomes a choice, so
  // neither version is lost and the plain clock reading is kept.
  return now - Date.parse(writtenAt) >= STUCK_AFTER && now - firstSeen >= control.timings.heldSaveSettle;
}
