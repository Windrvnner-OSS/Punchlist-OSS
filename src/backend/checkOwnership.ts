/**
 * Who owns this PC's work on a check round (#2009). The commands waiting on the round own it: it ends when the last
 * of them is stopped (`WorkOwners`). Work no command waits on (a takeover, a poll check, a round that carries on by
 * itself) is the app's and ends only with the host. One entry per round, so a first pass and a check that waits
 * behind it never share an owner.
 */
import { withHostSignIn, withStopSignal } from './signInToken';
import { ownerStop, runAsWork, WorkOwners } from './workOwners';

export interface CheckOwnership {
  /** the stop of the command the code now running serves, or none for host work: only command code asks */
  ownerStop(): AbortSignal | undefined;
  /** `owner`, a command's stop, waits on the round (none: the app owns it); `stopped` runs if its last owner stops */
  join(roundId: string, stopped: () => void, owner?: AbortSignal): void;
  /** the command that stopped waiting for its own reasons: a round with no owner left carries on by itself */
  finish(stop: AbortSignal): void;
  /** whether the round's owners have all been stopped, so the work on it has ended */
  stopped(roundId: string): boolean;
  /** the round is over, or this PC has left it for another: no entry is kept, and work still out on it ends */
  drop(roundId: string): void;
  /** runs the round's work under its owners' stop, in place of the stop of the command that calls it */
  run<T>(roundId: string, work: () => T): T;
}

/** `host` is the host's own stop: work whose stop is only that is host work, not a command's. */
export function checkOwnership(host: AbortSignal | undefined): CheckOwnership {
  const rounds = new Map<string, WorkOwners>();
  const entryFor = (roundId: string, stopped: () => void) => {
    const known = rounds.get(roundId);
    if (known && !known.signal.aborted) return known;
    const made = new WorkOwners();
    // only a stop of the round's owners is a stop to leave for; a round that was dropped has nothing to leave
    made.signal.addEventListener('abort', () => rounds.get(roundId) === made && stopped(), { once: true });
    rounds.set(roundId, made);
    return made;
  };
  const mine = () => ownerStop(host);
  return {
    ownerStop: mine,
    join: (roundId, stopped, owner) => entryFor(roundId, stopped).join(owner),
    finish(stop) {
      for (const work of rounds.values()) work.finish(stop);
    },
    stopped: (roundId) => !!rounds.get(roundId)?.signal.aborted,
    drop(roundId) {
      // nothing more is wanted of the round's work: a batch still out on it ends with it
      const entry = rounds.get(roundId);
      rounds.delete(roundId);
      entry?.cancel();
    },
    run(roundId, work) {
      const entry = rounds.get(roundId);
      // the app's work has no stop but the host's, and the round's own end (`drop`)
      const stops = [host, entry?.signal].filter((stop) => stop !== undefined);
      const stop = stops.length > 1 ? AbortSignal.any(stops) : stops[0];
      // the sign-in wait is the round's too: one command leaving cannot end the wait the other commands are in
      return runAsWork(() => withStopSignal(stop, () => withHostSignIn(stop, work)));
    },
  };
}
