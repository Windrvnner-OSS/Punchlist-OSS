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
