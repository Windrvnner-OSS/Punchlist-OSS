import type { Schedule } from './storeSeams';
import type { Time } from './storeTime';

/** Own the Store's callback sources and the work they have already started (#1739). */
export class StoreLifetime {
  private readonly sources = new Set<() => void>();
  private readonly work = new Set<Promise<unknown>>();
  private stopping = false;
  private heartbeat: (() => void) | null = null;
  private disposed = false;
  private retainingHeartbeat = false;

  constructor(private readonly time: Time) {}

  own(dispose?: () => void): () => void {
    if (!dispose) return () => undefined;
    if (this.stopping) {
      dispose();
      return () => undefined;
    }
    const cancel = () => {
      if (this.sources.delete(cancel)) dispose();
    };
    this.sources.add(cancel);
    return cancel;
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    const settled = () => { this.work.delete(work); };
    void work.then(settled, settled);
    return work;
  }

  run(work: () => Promise<unknown>) {
    if (!this.stopping) this.track(work());
  }

  after(ms: number, callback: () => unknown, unref = false): () => void {
    return this.once((run) => this.time.after(ms, run, unref), callback);
  }

  once(schedule: Schedule, callback: () => unknown): () => void {
    if (this.stopping) return () => undefined;
    const cancel = this.own(schedule(() => {
      this.sources.delete(cancel);
      this.invoke(callback);
    }));
    return cancel;
  }

  repeat(ms: number, callback: () => unknown): () => void {
    if (this.stopping) return () => undefined;
    return this.own(this.time.repeat(ms, () => this.invoke(callback)));
  }

  get quiescing(): boolean {
    return this.stopping;
  }

  /** #1739: Waking a retired watcher lets it finish without waiting for its next timer. */
  wait(ms: number, register?: (wake: () => void) => void): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = this.own(resolve);
      const cancel = this.after(ms, finish);
      register?.(() => {
        cancel();
        finish();
      });
    });
  }

  // #1739: Work already in flight can still need its heartbeat while ordinary sources are stopped.
  pulse(on: boolean, ms: number, stamp: () => void) {
    if (this.disposed) return;
    if (on && !this.heartbeat) {
      stamp();
      this.heartbeat = this.time.repeat(ms, stamp, true);
    }
    if (!on && !this.retainingHeartbeat) this.stopBeat();
  }

  retainHeartbeat() {
    this.retainingHeartbeat = true;
  }

  get activeHeartbeat(): (() => void) | null {
    return this.heartbeat;
  }

  private stopBeat() {
    this.heartbeat?.();
    this.heartbeat = null;
  }

  dispose() {
    this.disposed = true;
    this.stop();
    this.stopBeat();
  }

  private invoke(callback: () => unknown) {
    if (this.stopping) return;
    const work = callback();
    if (work instanceof Promise) this.track(work);
  }

  stop() {
    this.stopping = true;
    for (const cancel of this.sources) cancel();
  }

  async drain() {
    this.stop();
    while (this.work.size) await Promise.allSettled([...this.work]);
  }
}
