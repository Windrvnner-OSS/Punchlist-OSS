import { currentStopSignal } from './signInToken';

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
   * A command starts waiting on this work, with its stop. A caller with no stop (host work) adopts it. A joiner of
   * adopted work is not an owner. A stop that has already come ends the work at once.
   */
  join(stop: AbortSignal | undefined): void {
    if (!stop || this.appOwned) {
      this.adopt();
      return;
    }
    if (this.owners.has(stop)) return;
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

  /**
   * The work of a merged round joins this one: its owners wait here, adopted stays adopted, and it ends when this ends,
   * so a batch still out in the merged round ends with the stop that ends the kept one.
   */
  absorb(other: WorkOwners): void {
    if (other.appOwned) this.adopt();
    for (const stop of other.owners.keys()) {
      other.release(stop);
      this.join(stop);
    }
    if (this.signal.aborted) other.cancel(this.signal.reason);
    else this.signal.addEventListener('abort', () => other.cancel(this.signal.reason), { once: true });
  }

  /** Ends the work now, for a reason. */
  cancel(reason: unknown): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  /** The work is over or merged away: lets go of every owner without ending anything. */
  end(): void {
    for (const stop of [...this.owners.keys()]) this.release(stop);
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
  const stop = currentStopSignal();
  return stop === host ? undefined : stop;
}
