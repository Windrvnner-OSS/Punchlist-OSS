/**
 * When this PC first saw each pending draft that another PC asked for, by this PC's own clock (#24). A draft from
 * another PC is given up once this PC has seen it pending for DRAFT_GIVE_UP_MS. Its own `at` was stamped by the other
 * PC's clock, and the two clocks can differ by more than that. The times are kept in this PC's local store, so a
 * restart does not start the wait again; a draft not seen before counts as seen now, never as old.
 */
import { editLocal } from './localSettings';
import type { LocalStore } from '../ports';

/**
 * a draft asked for on another PC is taken as abandoned once this PC has seen it pending this long, by its own clock
 * (`seenSince`, #24): the same 15 minutes after which a quiet PC's round is taken over
 */
export const DRAFT_GIVE_UP_MS = 15 * 60_000;

/** The stored times for one deal, by request. Absent or malformed stored entries count as never seen. */
const storedTimes = (value: unknown) =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

const keyOf = (dealId: string) => `draftsSeen:${dealId}`;

function pendingTimes(value: unknown, opIds: string[], now: number) {
  const stored = storedTimes(value);
  return new Map(opIds.map((id) => {
    const at = stored[id];
    return [id, typeof at === 'number' && Number.isFinite(at) ? at : now];
  }));
}

/**
 * When this PC first saw each of these requests, in milliseconds. Only these are kept, so the stored list holds the
 * deal's drafts still pending from other PCs and no more. A time is kept as first stored, even when it is after `now`
 * (this PC's clock was put back): the wait then runs longer, never shorter. A failing write is ignored: the drafts are
 * still waited on. A read failure propagates so the caller can hold the drafts and retry the observation.
 */
export function seenSince(local: LocalStore, dealId: string, opIds: string[], now: number): Map<string, number> {
  const key = keyOf(dealId);
  const observed = storedTimes(local.read(key));
  const seen = pendingTimes(observed, opIds, now);
  if (Object.keys(observed).length === seen.size && [...seen].every(([id, at]) => observed[id] === at)) return seen;
  const saved = editLocal(local, key, (value) => {
    const current = storedTimes(value);
    const times = pendingTimes(current, opIds, now);
    const next: Record<string, number> = Object.assign(Object.create(null), Object.fromEntries(times));
    // A draft another Store just discovered was never part of this Store's pending list.
    for (const [id, at] of Object.entries(current)) {
      if (!Object.hasOwn(observed, id) && !Object.hasOwn(next, id) && typeof at === 'number' && Number.isFinite(at)) {
        next[id] = at;
      }
    }
    return next;
  });
  if (saved.ok) return pendingTimes(saved.value, opIds, now);
  return pendingTimes(local.read(keyOf(dealId)), opIds, now);
}

/** Remaining waits for another PC's drafts. An unreadable sighting propagates to the recovery caller. */
export function draftWaits(local: LocalStore, dealId: string, opIds: string[], now: number): Map<string, number> {
  const waits = new Map<string, number>();
  for (const [id, at] of seenSince(local, dealId, opIds, now)) {
    const remaining = DRAFT_GIVE_UP_MS - Math.max(0, now - at);
    if (remaining > 0) waits.set(id, remaining);
  }
  return waits;
}
