/**
 * What the Store tells its window without naming the window: an announcement to whoever subscribed, and a render
 * scheduled on whatever scheduler the shell gave (the browser's frame, or a timer where there is none).
 */

/** Runs a function once, a moment later; the returned function cancels it. */
export type Schedule = (fn: () => void) => () => void;

/** The default where no shell gives one: a short timer, about a frame. */
export const timerSchedule: Schedule = (fn) => {
  const timer = setTimeout(fn, 16);
  return () => clearTimeout(timer);
};

/** A set of listeners; `subscribe` returns how to stop listening. */
export class Subscribers<Args extends unknown[]> {
  private readonly listeners = new Set<(...args: Args) => void>();

  subscribe = (listener: (...args: Args) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  notify(...args: Args) {
    for (const listener of this.listeners) listener(...args);
  }
}

/** One scheduled render at a time: later requests join it until it runs or is cancelled. */
export class PeerRender {
  private cancelScheduled: (() => void) | null = null;

  constructor(private readonly schedule: Schedule) {}

  get pending(): boolean {
    return this.cancelScheduled !== null;
  }

  defer(render: () => void) {
    if (this.cancelScheduled !== null) return;
    this.cancelScheduled = this.schedule(() => {
      this.cancelScheduled = null;
      render();
    });
  }

  cancel() {
    this.cancelScheduled?.();
    this.cancelScheduled = null;
  }
}
