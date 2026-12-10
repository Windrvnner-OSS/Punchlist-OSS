import { AsyncLocalStorage } from 'node:async_hooks';
import { currentStopSignal, withHostSignIn, withStopSignal } from './signInToken';

/**
 * Who owns a piece of shared work (#2009). The work belongs to the commands waiting on it: it ends when its last
 * waiting command is stopped, and keeps going while another still waits. Work no command waits on (a takeover, or a
 * round the app promised to finish) is adopted: it ends only with the host. The same rule as a shared fetch that is
 * aborted when its last observer leaves, and a child that dies with its parent unless it is explicitly detached.
 */
export class WorkOwners {
  private readonly controller = new AbortController();
  private readonly owners = new Map<AbortSignal, () => void>();
  private appOwned = false;
  private started = false;

  /** Aborts when the last owner is stopped; never, for adopted work. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Whether no command owns this work: it ends only with the host. */
  get adopted(): boolean {
    return this.appOwned;
  }

  /** How many commands wait on this work. */
  get count(): number {
    return this.owners.size;
  }

  /**
   * Who owns the work is decided once, by whoever creates it (the first join): a command's stop makes it that
   * command's; no stop (host work: a watcher) makes it the app's. Later joins only add commands to work a command
   * owns; a join with no stop changes nothing, and a command joining the app's work is not an owner. A stop that has
   * already come ends the work at once.
   */
  join(stop: AbortSignal | undefined): void {
    const created = !this.started;
    this.started = true;
    if (!stop) {
      if (created) this.adopt();
      return;
    }
    if (this.appOwned || this.owners.has(stop)) return;
    const stopped = () => this.stopped(stop);
    if (stop.aborted) {
      this.owners.set(stop, () => undefined);
      stopped();
      return;
    }
    stop.addEventListener('abort', stopped, { once: true });
    this.owners.set(stop, () => stop.removeEventListener('abort', stopped));
  }

  /**
   * A command stops waiting because it finished, not because it was stopped. Work still going with no owner left was
   * promised to finish (a check that carries on by itself), so it is adopted.
   */
  finish(stop: AbortSignal): void {
    if (!this.release(stop)) return;
    if (this.owners.size === 0 && !this.signal.aborted) this.adopt();
  }

  /** The work is not wanted any more (its round ended or was left for another): ends it, owned or adopted. */
  cancel(): void {
    for (const stop of [...this.owners.keys()]) this.release(stop);
    if (!this.signal.aborted) this.controller.abort(new Error('The round this work belonged to has ended'));
  }

  /** Adopts the work and lets go of every owner: only the host ends it now. */
  private adopt(): void {
    this.appOwned = true;
    for (const stop of [...this.owners.keys()]) this.release(stop);
  }

  private release(stop: AbortSignal): boolean {
    const forget = this.owners.get(stop);
    if (!forget) return false;
    forget();
    this.owners.delete(stop);
    return true;
  }

  private stopped(stop: AbortSignal): void {
    if (!this.release(stop) || this.appOwned || this.owners.size > 0) return;
    this.controller.abort(stop.reason);
  }
}

/**
 * The stop of the command the code now running serves, as an owner of shared work (#2009), or none when it serves the
 * host (`host` is the host's own stop): host work adopts what it joins.
 */
export function ownerStop(host: AbortSignal | undefined): AbortSignal | undefined {
  if (insideWork.getStore()) return undefined;
  const stop = currentStopSignal();
  return stop === host ? undefined : stop;
}

const insideWork = new AsyncLocalStorage<true>();

/** Runs shared work, in which no code is a command: nothing in it asks for an owner (`ownerStop`). */
const runAsWork = <T,>(work: () => T): T => insideWork.run(true, work);

/**
 * Runs a shared read that later callers join (a preview read, the issues list attachment, the phrasing run) under the
 * host's stop and the stop of the callers waiting on it (`owned`, from `WorkOwners`): it ends when the host stops, or
 * when the last caller waiting on it is stopped. Its sign-in wait is the host's, so a refused or expired token still
 * waits for its replacement, and a caller leaving while another waits cannot end that wait. Work no caller owns (the
 * issues list attachment, a file write a stop does not touch) passes no `owned`.
 */
export function runSharedWork<T>(host: AbortSignal | undefined, work: () => T, owned?: AbortSignal): T {
  const stops = [host, owned].filter((stop) => stop !== undefined);
  const stop = stops.length > 1 ? AbortSignal.any(stops) : stops[0];
  return runAsWork(() => withStopSignal(stop, () => withHostSignIn(stop, work)));
}
