/**
 * The host's one owner of its own life (the host process lifecycle). Everything that ends a host goes through the same
 * bounded shutdown: `stop host`, SIGTERM, SIGINT and SIGHUP, and a fatal error. Every step is written to the
 * host's log, with the exact text of any error (Decision: No error is thrown away).
 */
import { inspect } from 'node:util';
import { errorChainText } from '../domain/result';
import type { HostEventLog } from './hostLog';

export type Phase = 'starting' | 'ready' | 'stopping';
/** The drain: replies finish, the runtime closes, the endpoint is released. `step` names what it is waiting on. */
export type Teardown = (step: (name: string) => void) => Promise<void>;

interface LifecycleProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code: number): void;
}

interface LifecycleOptions {
  process: LifecycleProcess;
  log: Pick<HostEventLog, 'event'>;
  /** `timings.modelWait` plus `timings.hostStopGrace`: how long a drain may take before the host exits anyway. */
  stopMs: number;
  signals: readonly string[];
}

/** An error with its causes, or any other thrown value with its contents. */
const thrownText = (value: unknown) => value instanceof Error ? errorChainText(value) : inspect(value, { depth: 4 });

/**
 * Runs a teardown inside its deadline and leaves the process: with `exitCode` when it ends, with 1 when it throws or
 * when the deadline passes first (the kernel frees what the host held). `step` records what the drain is waiting on.
 */
function boundedDrain({ process: host, log, stopMs }: Pick<LifecycleOptions, 'process' | 'log' | 'stopMs'>) {
  let pending = 'starting the host';
  let timer: NodeJS.Timeout | undefined;
  const leave = (code: number) => {
    clearTimeout(timer);
    host.exit(code);
  };
  /** Start the one deadline of a stop (a second call keeps it): past it the host exits 1, its log naming the step. */
  function arm() {
    if (timer) return;
    timer = setTimeout(() => {
      log.event('stopTimeout', { step: pending, afterMs: stopMs });
      leave(1);
    }, stopMs);
    timer.unref();
  }
  async function drain(run: Teardown, exitCode: () => number) {
    arm();
    try {
      await run((name) => { pending = name; });
      log.event('stopped');
      leave(exitCode());
    } catch (error) {
      log.event('teardownFailed', { cause: thrownText(error), step: pending });
      leave(1);
    }
  }
  /** Run a teardown inside the deadline without leaving: the caller ends the process once it has said why. */
  async function release(run: Teardown) {
    arm();
    await run((name) => { pending = name; }).catch((error) => {
      log.event('teardownFailed', { cause: thrownText(error), step: pending });
    });
  }
  return { arm, drain, release, leave, step: (name: string) => { pending = name; } };
}

interface HandlerState {
  phase: () => Phase;
  closing: () => boolean;
  attached: () => boolean;
  shutdown: (code: number) => Promise<void>;
  leave: (code: number) => void;
}

/** Signals start the shutdown (a second one leaves at once); a fatal error drains if it still can, else leaves. */
function installHandlers({ process: host, log, signals }: LifecycleOptions, state: HandlerState) {
  const onSignal = (signal: string) => {
    if (state.closing()) {
      log.event('secondSignal', { signal });
      state.leave(1);
      return;
    }
    log.event('signal', { signal, phase: state.phase() });
    void state.shutdown(0);
  };
  const onFatal = (kind: string, error: unknown) => {
    log.event('fatal', { kind, cause: thrownText(error), phase: state.phase() });
    if (state.closing() || !state.attached()) {
      state.leave(1);
      return;
    }
    void state.shutdown(1);
  };
  for (const signal of signals) host.on(signal, () => onSignal(signal));
  host.on('uncaughtException', (error) => onFatal('uncaughtException', error));
  host.on('unhandledRejection', (reason) => onFatal('unhandledRejection', reason));
}

export function hostLifecycle(options: LifecycleOptions) {
  const { arm, drain, release, leave, step } = boundedDrain(options);
  let phase: Phase = 'starting';
  let teardown: Teardown | undefined;
  let closing: Promise<void> | undefined;
  let signalWaiting = false;
  let exitCode = 0;

  const begin = (run: Teardown) => {
    phase = 'stopping';
    options.log.event('phase', { phase });
    return drain(run, () => exitCode);
  };

  /** Ask for the shutdown; `code` is the exit code a clean drain ends with. Held until the endpoint is owned. */
  function shutdown(code = 0): Promise<void> {
    exitCode = Math.max(exitCode, code);
    if (closing) return closing;
    if (!teardown) {
      signalWaiting = true;
      arm(); // a start that never ends cannot hold the host past its stop bound
      closing = new Promise<void>(() => undefined);
      return closing;
    }
    closing = begin(teardown);
    return closing;
  }

  return {
    phase: () => phase,
    /** True from the moment a shutdown is asked for, on every path. */
    stopping: () => closing !== undefined,
    /** Install the handlers; first thing in the host's `main()`. */
    begin() {
      installHandlers(options, {
        phase: () => phase,
        closing: () => closing !== undefined,
        attached: () => teardown !== undefined,
        shutdown,
        leave,
      });
      options.log.event('phase', { phase });
    },
    /**
     * The drain for a start that failed after the host owned its endpoint: the same teardown, deadline and single
     * run as a stop, but the host does not exit until the failure has been reported.
     */
    release(): Promise<void> {
      if (closing) return closing;
      if (!teardown) return Promise.resolve();
      phase = 'stopping';
      options.log.event('phase', { phase });
      closing = release(teardown);
      return closing;
    },
    /** Start the stop deadline now (a later call keeps it), for a start that fails before the host can drain. */
    arm,
    step, // what the host is doing, for the log if a drain or a start fails
    /** The host owns its endpoint and can drain; a signal that came earlier runs now. */
    attach(run: Teardown) {
      teardown = run;
      if (signalWaiting) closing = begin(run);
    },
    /** The host said hello (or could not). */
    ready() {
      phase = 'ready';
      options.log.event('phase', { phase });
    },
    shutdown,
  };
}
