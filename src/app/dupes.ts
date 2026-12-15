import type { Deal } from '../domain/model';
import { namesMatch } from '../domain/names';
import type { RoomMatch, RoomOverlap } from '../ports';
import type { State } from './state';
import { cleanName, withProject } from './commands/deals';

/**
 * Is a new deal one the team already has? Two deals may share a name, and are told apart by their counterparty and
 * the day each was made, so a name alone never counts. What does count, the data room first:
 *   - the data room: every document of the deal's data room is among the new folders' files (`room`);
 *   - the name and the counterparty both: the same name, and the same counterparty, given on both.
 * A folder another deal also reads does not count by itself: a shared folder can serve many deals, and
 * when it is that deal's data room, the data room check finds it. The likeliest deal comes back, with what was found,
 * for the person to choose; nothing is ever refused.
 */
export interface Twin { deal: Deal; room?: RoomMatch; named: boolean }

/** a complete room match is an overlap of every document it counts */
const roomAsOverlap = (room: RoomMatch): RoomOverlap => ({ ...room, documents: room.matched });

/**
 * What the duplicate prompt shows: the existing deal's stored details beside the new deal's, and how many of the
 * existing data room's documents the new folders hold. `overlap` is that count when the twin was not found by its data
 * room; `documentsMatched` is null when no folders were compared (#1739).
 */
export function twinSimilarities(
  twin: Twin,
  wanted: { counterparty?: string; product?: string; sector?: string; technology?: string },
  overlap?: RoomOverlap,
) {
  const compared = twin.room ? roomAsOverlap(twin.room) : overlap?.dealId === twin.deal.id ? overlap : undefined;
  return {
    counterparty: twin.deal.counterparty,
    newCounterparty: wanted.counterparty ?? '',
    createdAt: twin.deal.createdAt,
    structure: twin.deal.product,
    newStructure: wanted.product ?? '',
    sector: twin.deal.sector,
    newSector: wanted.sector ?? '',
    technology: twin.deal.technology,
    newTechnology: wanted.technology ?? '',
    documentsMatched: compared?.matched ?? null,
    documentsInExistingRoom: compared?.documents ?? null,
    documentsInNewFolders: compared?.files ?? null,
  };
}

export function likelyTwin(
  state: Pick<State, 'deals'>,
  wanted: { name: string; counterparty?: string },
  room: RoomMatch[] = [],
): Twin | null {
  const name = withProject(cleanName(wanted.name));
  const counterparty = wanted.counterparty?.trim();
  const found = Object.values(state.deals).map((deal): Twin & { score: number } => {
    const r = room.find((m) => m.dealId === deal.id);
    const named = !!counterparty && namesMatch(deal.name, name) && namesMatch(deal.counterparty, counterparty);
    return { deal, ...(r ? { room: r } : {}), named, score: (r ? 2 : 0) + (named ? 1 : 0) };
  }).filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score
      || (b.room?.matched ?? 0) - (a.room?.matched ?? 0)
      || b.deal.createdAt.localeCompare(a.deal.createdAt));
  if (!found.length) return null;
  const { score: _score, ...twin } = found[0];
  return twin;
}
