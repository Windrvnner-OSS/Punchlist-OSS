/**
 * A check round that ends for an older one (#2009). Two rounds of one kind open at once (a recheck of chosen items
 * never counts): the older, by round id, goes on, and the newer ends here, written as `abandoned` with `to`. This PC's
 * waiting commands ask again and join the older one as its owners; nothing moves between the rounds and nothing is
 * combined. What the newer round had written stays in the log; a batch still out in it writes nothing more.
 * What it needs from the round machinery comes in as a `RoundYieldPort`.
 */
import { openRounds, type Observer, type RLine, type RoundState, type View } from './rounds';

export interface RoundYieldPort {
  me: string;
  /** how long a PC may be quiet and still count as live */
  lapse: number;
  /** the PCs of the round that are live now */
  liveIn(dealId: string, R: RoundState, ob: Observer): string[];
  /** whether this PC is still in round `roundId` on the deal */
  stillIn(dealId: string, roundId: string): boolean;
  say(dealId: string, line: Pick<RLine, 'abandoned'>): Promise<unknown>;
  /** this PC stops watching the round, and work still out on it ends */
  stopWatch(dealId: string, roundId: string): void;
  /** runs a first pass over the documents the ended round did not cover */
  firstPassLater(dealId: string): void;
}

export function roundYield(port: RoundYieldPort) {
  /** the rounds this PC ended for an older one: the first pass that waits on one goes on in the older round */
  const yielded = new Set<string>();
  /** the deals a first pass call is running on now: it follows a yield itself */
  const passing = new Set<string>();
  /** True when this PC's round R ended for an older one. */
  async function yieldToOlder(dealId: string, v: View, ob: Observer, R: RoundState): Promise<boolean> {
    if (R.def.kind === 'items') return false;
    const olderOpen = (y: RoundState) =>
      y.def.kind === R.def.kind && y.def.id < R.def.id && port.liveIn(dealId, y, ob).length;
    const older = openRounds(v).find(olderOpen);
    // a round whose starter is live elsewhere is that PC's to end
    if (!older || !(R.def.by === port.me || !ob.live(R.def.by, port.lapse))) return false;
    if (!port.stillIn(dealId, R.def.id)) return false;                  // this PC has moved on meanwhile
    await port.say(dealId, { abandoned: { round: R.def.id, to: older.def.id } });
    yielded.add(R.def.id);
    port.stopWatch(dealId, R.def.id);
    // a first pass nobody waits on goes on in the older round, as after any round; one that waits follows by itself
    if (R.def.kind === 'first' && !passing.has(dealId)) port.firstPassLater(dealId);
    return true;
  }
  return { yielded, passing, yieldToOlder };
}
