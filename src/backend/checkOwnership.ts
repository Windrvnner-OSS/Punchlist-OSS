/**
 * Who owns this PC's work on a check round (#2009). The commands waiting on the round own it: it ends when the last
 * of them is stopped (`WorkOwners`). Work no command waits on (a takeover, a poll check, a round that carries on by
 * itself) is the app's and ends only with the host. One entry per round, so a first pass and a check that waits
 * behind it never share an owner.
 */
import { currentStopSignal, withStopSignal } from './signInToken';
import { WorkOwners } from './workOwners';

export interface CheckOwnership {
  /** this code's owner: the stop of the command it serves, or none for host work (see `ownerStop`) */
  ownerStop(): AbortSignal | undefined;
  /** the code now running waits on the round; `stopped` runs once when its last owner is stopped */
  join(roundId: string, stopped: () => void): void;
  /** the command that stopped waiting for its own reasons: a round with no owner left carries on by itself */
  finish(stop: AbortSignal): void;
  /** the round `from` was merged into `to`: its owners wait on `to` */
  merge(from: string, to: string): void;
  /** whether the round's owners have all been stopped, so the work on it has ended */
  stopped(roundId: string): boolean;
  /** the round is over: no entry is kept */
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
    made.signal.addEventListener('abort', stopped, { once: true });
    rounds.set(roundId, made);
    return made;
  };
  const ownerStop = () => {
    const stop = currentStopSignal();
    return stop === host ? undefined : stop;
  };
  return {
    ownerStop,
    join: (roundId, stopped) => entryFor(roundId, stopped).join(ownerStop()),
    finish(stop) {
      for (const work of rounds.values()) work.finish(stop);
    },
    merge(from, to) {
      const gone = rounds.get(from);
      rounds.delete(from);
      if (gone) rounds.get(to)?.absorb(gone);
    },
    stopped: (roundId) => !!rounds.get(roundId)?.signal.aborted,
    drop: (roundId) => void rounds.delete(roundId),
    run(roundId, work) {
      const owned = rounds.get(roundId)?.signal;
      const stops = [host, owned].filter((stop) => stop !== undefined);
      return withStopSignal(stops.length > 1 ? AbortSignal.any(stops) : stops[0], work);
    },
  };
}
