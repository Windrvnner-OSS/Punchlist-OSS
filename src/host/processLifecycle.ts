/**
 * The host's one owner of its own life (the host process lifecycle). Everything that ends a host goes through the same
 * bounded shutdown: `stop host`, SIGTERM, SIGINT and SIGHUP, and a fatal error. A host that never becomes ready ends
 * itself. Every step is written to the host log, with the exact text of any error (Decision: No error is thrown away).
 */
import { inspect } from 'node:util';
import { errorChainText } from '../domain/result';
import type { HostEventLog } from './hostLog';

export type Phase = 'starting' | 'ready' | 'stopping';
/** What asked for the shutdown: a stop request, a signal, a fatal error, or the launcher's own message. */
export type StopCause = 'stop' | 'signal' | 'fatal' | 'message';
/** The drain: replies finish, the runtime closes, the endpoint is released. `step` names what it is waiting on. */
export type Teardown = (step: (name: string) => void) => Promise<void>;

interface LifecycleProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code: number): void;
}

interface LifecycleOptions {
  process: LifecycleProcess;
  log: Pick<HostEventLog, 'event'>;
  /** `timings.hostStart`: how long a start may take before the host ends itself. */
  startMs: number;
  /** `timings.modelWait` plus `timings.hostStopGrace`: how long a drain may take before the host exits anyway. */
  stopMs: number;
  signals: readonly string[];
}

/** An error with its causes, or any other thrown value with its contents. */
const thrownText = (value: unknown) => value instanceof Error ? errorChainText(value) : inspect(value, { depth: 4 });

export function hostLifecycle({ process: host, log, startMs, stopMs, signals }: LifecycleOptions) {
  let phase: Phase = 'starting';
  let teardown: Teardown | undefined;
  let closing: Promise<void> | undefined;
  let signalWaiting = false;
  let cause: StopCause | undefined;
  let exitCode = 0;
  let pending = 'starting the host';
  let timer: NodeJS.Timeout | undefined;
  const step = (name: string) => { pending = name; };

  function leave(code: number) {
    clearTimeout(timer);
    host.exit(code);
  }

  /** An armed deadline ends the host with `event` and the step still pending (the kernel frees what it held). */
  function arm(ms: number, event: string) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      log.event(event, { step: pending, afterMs: ms });
      leave(1);
    }, ms);
    timer.unref();
  }

  async function drain(run: Teardown) {
    phase = 'stopping';
    arm(stopMs, 'stopTimeout');
    log.event('phase', { phase });
    try {
      await run(step);
      log.event('stopped');
      leave(exitCode);
    } catch (error) {
      log.event('teardownFailed', { cause: thrownText(error), step: pending });
      leave(1);
    }
  }

  /** Ask for the shutdown; `code` is the exit code a clean drain ends with. Held until the endpoint is owned. */
  function shutdown(code = 0, why: StopCause = 'stop'): Promise<void> {
    exitCode = Math.max(exitCode, code);
    cause ??= why;
    if (closing) return closing;
    if (!teardown) {
      signalWaiting = true;
      closing = new Promise<void>(() => undefined);
      return closing;
    }
    closing = drain(teardown);
    return closing;
  }

  function onSignal(signal: string) {
    if (closing) {
      log.event('secondSignal', { signal });
      leave(1);
      return;
    }
    log.event('signal', { signal, phase });
    void shutdown(0, 'signal');
  }

  function onFatal(kind: string, error: unknown) {
    log.event('fatal', { kind, cause: thrownText(error), phase });
    if (closing || !teardown) {
      leave(1);
      return;
    }
    void shutdown(1, 'fatal');
  }

  return {
    phase: () => phase,
    /** True from the moment a shutdown is asked for, on every path. */
    stopping: () => closing !== undefined,
    cause: () => cause,
    /** Install the handlers and start the start watchdog; first thing in the host's `main()`. */
    begin() {
      for (const signal of signals) host.on(signal, () => onSignal(signal));
      host.on('uncaughtException', (error) => onFatal('uncaughtException', error));
      host.on('unhandledRejection', (reason) => onFatal('unhandledRejection', reason));
      arm(startMs, 'startTimeout');
      log.event('phase', { phase });
    },
    /** What the host is doing while it starts, for the log if the start never ends. */
    step,
    /** The host owns its endpoint and can drain; a signal that came earlier runs now. */
    attach(run: Teardown) {
      teardown = run;
      if (!signalWaiting) return;
      closing = drain(run);
    },
    /** The host said hello (or could not): the start watchdog ends. */
    ready() {
      phase = 'ready';
      clearTimeout(timer);
      log.event('phase', { phase });
    },
    shutdown,
  };
}
