import { resultGroups, type RoundKind, type View } from './rounds';

/**
 * When each merged check began: the first of its rounds' plans and its openings, by line number. `counted` says which
 * rounds and openings take part (an opening can merge before it has a plan).
 */
function checkStarts(
  view: View,
  group: (id?: string) => string | undefined,
  counted: (id: string, kind: RoundKind) => boolean,
) {
  const starts = new Map<string, number>();
  const note = (id: string, n: number) => {
    const check = group(id)!;
    starts.set(check, Math.min(starts.get(check) ?? n, n));
  };
  for (const [id, { n, def }] of view.rounds) if (counted(id, def.kind)) note(id, n);
  for (const [id, { n, kind }] of view.openings) if (counted(id, kind) && starts.has(group(id)!)) note(id, n);
  return starts;
}

/** A merged check began with its first opening, independent of the order its plans and merges arrived (#795). */
export function isLatestCheck(view: View, roundId: string): boolean {
  const group = resultGroups(view.lines);
  // a recheck of chosen items replaces no check's results, unless it is the round asked about (#1739)
  const starts = checkStarts(view, group, (id, kind) => kind !== 'items' || id === roundId);
  const started = starts.get(group(roundId)!);
  return started !== undefined && [...starts.values()].every((other) => other <= started);
}

/**
 * Whether a recheck of chosen items began after the check `roundId` belongs to did (#1739). A held batch of that check
 * is not written then: it could replace the recheck's results, and the check had ended before the recheck began.
 */
export function recheckedSince(view: View, roundId: string): boolean {
  const group = resultGroups(view.lines);
  const starts = checkStarts(view, group, () => true);
  const began = starts.get(group(roundId)!);
  const rechecks = [...view.rounds].filter(([id, round]) => round.def.kind === 'items' && id !== roundId);
  return began !== undefined && rechecks.some(([id]) => (starts.get(group(id)!) ?? 0) > began);
}
