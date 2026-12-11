import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { chained, whenSettled } from '../src/domain/errors';
import { noted } from '../src/ports/errorNotes';
import { processWait, wholeWaitMs } from './deadlines';
import { currentProcessEntry, type ProcessEntry } from './setup/processLaunchContext';

type Clock = {
  now: () => number;
  // All scheduled callbacks run asynchronously.
  schedule: (run: () => void, ms: number) => () => void;
};

const realClock: Clock = {
  now: () => performance.now(),
  schedule(run, ms) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export type ChildPhases = Readonly<{ clock: Clock; workBy: number; hardBy: number; outerBy: number }>;
type Budget = { entry: ProcessEntry; phases: ChildPhases };
const scope = new AsyncLocalStorage<Budget>();
const reportingMs = 250;
const hardMs = 750;
const closeGraceMs = 250;

function phases(clock: Clock, outerBy: number): ChildPhases {
  const hardBy = outerBy - reportingMs;
  return { clock, outerBy, hardBy, workBy: hardBy - hardMs };
}

function budget(entry: ProcessEntry): Budget {
  const inherited = scope.getStore();
  return inherited?.entry === entry ? inherited : { entry, phases: phases(realClock, entry.outerBy) };
}

export function approvedChildPhases(name: string): ChildPhases {
  const entry = currentProcessEntry();
  if (!entry?.approved) {
    const site = entry ? `${entry.label} has ${entry.timeout} ms` : 'no active registration';
    throw new Error(`Cannot launch ${name}: ${site}; use the shared process deadline`);
  }
  return budget(entry).phases;
}

export function admitChild(name: string): ChildPhases {
  const admitted = approvedChildPhases(name);
  if (!waitBefore(admitted.clock, admitted.workBy)) throw new Error(`No process work time remains for ${name}`);
  return admitted;
}

export function withProcessWorkClockForTest<T>(clock: Clock, run: () => T): T {
  const admitted = admitChild('mock-transport clock');
  const entry = currentProcessEntry()!;
  const remaining = admitted.outerBy - admitted.clock.now();
  const outerBy = clock.now() + remaining;
  return scope.run({ entry, phases: { ...admitted, clock, outerBy,
    workBy: outerBy - (admitted.outerBy - admitted.workBy),
    hardBy: outerBy - (admitted.outerBy - admitted.hardBy),
  } }, run);
}

export function withProcessWorkLimitForTest<T>(ms: number, run: () => T): T {
  const admitted = admitChild('short process probe');
  const entry = currentProcessEntry()!;
  const outerBy = Math.min(admitted.outerBy, admitted.clock.now() + ms + hardMs + reportingMs);
  const limited = phases(admitted.clock, outerBy);
  const workBy = Math.min(admitted.workBy, limited.workBy);
  const hardBy = Math.min(admitted.hardBy, limited.hardBy);
  return scope.run({ entry, phases: { ...limited, workBy, hardBy } }, run);
}

export function processWorkRemaining(): number | undefined {
  const entry = currentProcessEntry();
  if (!entry?.approved) return undefined;
  const { clock, workBy } = budget(entry).phases;
  return workBy - clock.now();
}

// Named proof polls clip their nested reads without charging them a second shutdown reserve.
export function processPollDeadline() {
  const entry = currentProcessEntry();
  if (!entry?.approved) return undefined;
  const parent = budget(entry).phases;
  const workBy = Math.min(parent.workBy, parent.clock.now() + processWait.timeout);
  const hardBy = Math.min(parent.hardBy, workBy + hardMs);
  const outerBy = Math.min(parent.outerBy, hardBy + reportingMs);
  const child = { clock: parent.clock, workBy, hardBy, outerBy };
  return {
    read: <T>(run: () => T): T => scope.run({ entry, phases: child }, run),
    atReport: (run: () => void) => at(child.clock, hardBy, run),
    workLeft: () => waitBefore(child.clock, workBy),
    pause: (ms: number) => new Promise<void>((resolve) => { child.clock.schedule(resolve, ms); }),
  };
}

export function waitBefore(clock: Clock, by: number): number | undefined {
  const remaining = by - clock.now();
  return Number.isFinite(remaining) && remaining >= 1 ? wholeWaitMs(remaining) : undefined;
}

function at(clock: Clock, by: number, run: () => void): () => void {
  const ms = waitBefore(clock, by);
  if (ms !== undefined) return clock.schedule(run, ms);
  run();
  return () => undefined;
}

type HardStopMode = 'hard' | 'hard-handle';
export type StopMode = HardStopMode | 'sigint' | 'proof-host' | 'provider-host';
type Shutdown = { mode: StopMode; name: string; cause?: unknown; expired?: boolean };
type State<T> = {
  value?: T;
  startup?: Error;
  shutdown?: Shutdown;
  delivered: boolean;
  forcing: boolean;
  done: boolean;
};
type Actions = {
  hard: (handleOnly: boolean) => Promise<Error | null>;
  fallback: () => void;
  request: (mode: Exclude<StopMode, HardStopMode>) => void;
  dispose: () => void;
  captured: () => string;
};

class ChildLadder<T> {
  readonly result: Promise<T>;
  private state: State<T> = { delivered: false, forcing: false, done: false };
  private cancelWork = () => {};
  private cancelCutoff = () => {};
  private cancelForce = () => {};
  private cancelCloseGrace?: () => void;
  private readonly launchedAt: number;
  private stdoutAt?: number;
  private exitedAt?: number;
  private closedAt?: number;
  private resolve!: (value: T) => void;
  private reject!: (error: unknown) => void;
  private stopResult?: Promise<void>;

  constructor(private name: string, private phases: ChildPhases, private actions: Actions) {
    this.launchedAt = phases.clock.now();
    this.result = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // The caller receives the original rejection, even if it stops awaiting after an assertion.
    void whenSettled(this.result);
  }

  arm() {
    this.cancelWork = at(this.phases.clock, this.phases.workBy, () => {
      this.begin({ mode: 'hard', name: this.name, expired: true });
    });
  }

  close(value: T) {
    this.closedAt = this.phases.clock.now();
    this.state.value = value;
    if (!this.state.done && !this.state.shutdown && this.closedAt >= this.phases.workBy) {
      this.state.shutdown = { mode: 'hard', name: this.name, expired: true };
    }
    this.maybeFinish();
  }

  launcherExited() {
    this.exitedAt = this.phases.clock.now();
    this.maybeFinish();
  }

  stdoutReceived() {
    this.stdoutAt ??= this.phases.clock.now();
  }

  error(error: Error) {
    if (this.state.shutdown || this.state.done) {
      noted(error, `a late error from ${this.name}`);
      return;
    }
    this.state.startup = chained(`Could not run ${this.name}`, error);
    this.maybeFinish();
  }

  stop(mode: StopMode, name: string, cause?: unknown): Promise<void> {
    // A caller awaiting both result and stop keeps its interruption error on result.
    if (!this.stopResult) {
      this.stopResult = this.result.then(
        () => undefined,
        (error: unknown) => {
          if (cause !== undefined && error === cause) return;
          throw error;
        },
      );
      void whenSettled(this.stopResult);
    }
    this.begin({ mode, name, cause });
    return this.stopResult;
  }

  /** The parent owns this helper and can dispose it synchronously at the inherited cutoff. */
  cutOffHelper() {
    if (this.state.done) return;
    if (!this.state.shutdown) this.state.shutdown = { mode: 'hard', name: this.name, expired: true };
    this.cutoff();
  }

  private begin(shutdown: Shutdown) {
    if (this.state.done || this.state.shutdown) return;
    this.state.shutdown = shutdown;
    this.cancelWork();
    const { clock, workBy, hardBy } = this.phases;
    if (!waitBefore(clock, hardBy)) {
      this.force();
      this.cutoff();
      return;
    }
    this.cancelCutoff = at(clock, hardBy, () => this.cutoff());
    const request = shutdown.mode;
    if (request === 'hard' || request === 'hard-handle') {
      this.force();
      return;
    }
    const drainMs = request === 'proof-host' ? 20_000 : request === 'provider-host' ? 10_000 : Infinity;
    const forceBy = Math.min(workBy, clock.now() + drainMs);
    this.cancelForce = at(clock, forceBy, () => this.force());
    if (waitBefore(clock, forceBy) !== undefined) this.actions.request(request);
  }

  private force() {
    this.state.forcing = true;
    void this.actions.hard(this.state.shutdown?.mode === 'hard-handle').then(
      (error) => this.delivered(error),
      (error: unknown) => this.delivered(error),
    );
  }

  private delivered(error: unknown) {
    if (error != null) {
      if (this.state.done || this.state.shutdown?.cause !== undefined || this.state.shutdown?.expired) {
        noted(error, `hard delivery for ${this.name}`);
      } else {
        this.state.shutdown!.cause = chained(`Could not stop ${this.name}`, error);
      }
      if (this.state.done) return;
      this.actions.fallback();
    }
    this.state.delivered = true;
    this.maybeFinish();
  }

  private maybeFinish() {
    if (this.state.done) return;
    const { shutdown, value, delivered, startup } = this.state;
    if (startup) {
      this.finish(startup);
    } else if (value !== undefined && (!shutdown || delivered || !this.state.forcing)) {
      this.finish(this.primary());
    } else if (shutdown && this.exitedAt !== undefined && delivered && !this.cancelCloseGrace) {
      // Hard delivery finished. Allow tail output only within the remaining hard phase.
      const { clock, hardBy } = this.phases;
      this.cancelCloseGrace = at(clock, Math.min(hardBy, clock.now() + closeGraceMs), () => this.cutoff());
    }
  }

  private primary() {
    const stop = this.state.shutdown;
    if (stop?.cause !== undefined) return stop.cause;
    if (stop?.expired) {
      return new Error(`Timed out waiting for ${stop.name}${this.actions.captured()}\n${this.workTiming()}`);
    }
  }

  private workTiming() {
    const offset = (time?: number) => {
      if (time === undefined) return 'not observed';
      const delta = Math.floor(time - this.phases.workBy);
      return `${delta >= 0 ? '+' : ''}${delta}ms`;
    };
    const events = [
      `launch ${offset(this.launchedAt)}`, `first stdout ${offset(this.stdoutAt)}`,
      `exit ${offset(this.exitedAt)}`, `close ${offset(this.closedAt)}`,
    ];
    return `Relative to work deadline: ${events.join(', ')}`;
  }

  private cutoff() {
    if (this.state.done) return;
    const { shutdown, delivered } = this.state;
    if (!delivered) this.actions.fallback();
    const phase = delivered ? 'child close; a descendant may still hold the pipes' : 'hard delivery';
    const problem = new Error(`Unconfirmed shutdown for ${shutdown?.name ?? this.name}: ${phase}`);
    const primary = this.primary();
    if (shutdown?.cause !== undefined) {
      noted(problem, `shutdown for ${this.name}`);
      this.finish(primary);
    } else {
      this.finish(chained(`${problem.message}${this.actions.captured()}`, primary ?? problem));
    }
  }

  private finish(error: unknown) {
    if (this.state.done) return;
    this.state.done = true;
    this.cancelWork();
    this.cancelCutoff();
    this.cancelForce();
    this.cancelCloseGrace?.();
    this.actions.dispose();
    if (error !== undefined) this.reject(error);
    else this.resolve(this.state.value!);
  }
}

export function watchChild<T>(name: string, phases: ChildPhases, actions: Actions) {
  return new ChildLadder<T>(name, phases, actions);
}
