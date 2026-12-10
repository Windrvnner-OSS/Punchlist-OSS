import { once } from 'node:events';
import { type ChildProcess, fork, type ForkOptions, spawn, type SpawnOptions } from 'node:child_process';
import { chained, expected, isKind } from '../src/domain/errors';
import { noted } from '../src/ports/errorNotes';
import {
  admitChild, approvedChildPhases, type ChildPhases, type StopMode, waitBefore, watchChild,
} from './processChildLadder';
import { childOutput, type OutputObserver } from './processChildOutput';
import { linuxStat, startTimeCommand, startTimeOutput } from '../src/backend/processIdentity';
import { type InvokeTaskkill, killTree } from '../src/backend/officeProcess';

export const childGroup = { detached: process.platform !== 'win32', windowsHide: true };

/** Start watching at spawn time. A closed process is not done until all of its output has arrived. */
export function childClosed(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  return once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
}

// Leave most of the outer proof's reporting margin intact even if the hard stop cannot be confirmed.
const closeGraceMs = 250;

function destroyChildPipes(child: ChildProcess) {
  for (const stream of child.stdio) stream?.destroy();
}

async function stopChild(child: ChildProcess, closed: Promise<unknown>, what: string): Promise<Error> {
  const message = `Timed out waiting for ${what}`;
  let timer: ReturnType<typeof setTimeout>;
  const unconfirmed = new Promise<Error>((resolve) => {
    timer = setTimeout(() => {
      destroyChildPipes(child);
      resolve(new Error(`${message}; a descendant may still hold the pipes`));
    }, closeGraceMs);
  });
  const stopped = (async () => {
    const cause = child.pid === undefined ? null : await killTree(child.pid);
    if (cause) {
      child.kill('SIGKILL');
      destroyChildPipes(child);
      return new Error(message, { cause });
    }
    await closed;
    return new Error(message);
  })();
  return Promise.race([stopped, unconfirmed]).finally(() => clearTimeout(timer));
}

/** A deadline is a hard stop, even if the launcher already exited and its descendants still hold the pipes. */
export function childDeadline<T>(child: ChildProcess, closed: Promise<T>, what: string, timeout: number): Promise<T> {
  let stop: Promise<Error> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop = stopChild(child, closed, what);
      void stop.then(reject, reject);
    }, timeout);
  });
  return Promise.race([
    closed.then(async (result) => {
      if (stop) throw await stop;
      return result;
    }),
    expired,
  ]).finally(() => clearTimeout(timer));
}

type Launch = {
  name: string;
  file: string;
  args?: readonly string[];
  onOutput?: OutputObserver;
  onMessage?: (message: unknown) => void;
};
export type ChildSpec = Launch & (
  { kind?: 'spawn'; options?: Omit<SpawnOptions, 'detached' | 'timeout' | 'signal' | 'killSignal'> } |
  { kind: 'fork'; options?: Omit<ForkOptions, 'detached' | 'timeout' | 'signal' | 'killSignal'> }
);
export type ChildResult = Readonly<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}>;

function launch(spec: ChildSpec, group: boolean): ChildProcess {
  const args = [...spec.args ?? []];
  const topology = { windowsHide: true, detached: group && process.platform !== 'win32' };
  try {
    if (spec.kind === 'fork') return fork(spec.file, args, { silent: true, ...spec.options, ...topology });
    return spawn(spec.file, args, { ...spec.options, ...topology });
  } catch (error) {
    throw chained(`Could not launch ${spec.name}`, error);
  }
}

function captureError(name: string, work: () => void) {
  try {
    work();
  } catch (error) {
    const absent = ['ESRCH', 'ERR_IPC_DISCONNECTED', 'ERR_IPC_CHANNEL_CLOSED'];
    if (isKind(error, ...absent)) expected(error, ...absent);
    else noted(error, name);
  }
}

function send(child: ChildProcess, name: string, message: Parameters<ChildProcess['send']>[0]) {
  captureError(name, () => {
    child.send(message, (error) => { if (error) noted(error, name); });
  });
}

function managedTaskkill(name: string, phases: ChildPhases) {
  let cutOff: (() => void) | undefined;
  const invoke: InvokeTaskkill = async (file, args) => {
    if (!waitBefore(phases.clock, phases.hardBy)) throw new Error(`No hard delivery time remains for ${name}`);
    // The helper borrows the parent's hard phase and uses direct delivery, never taskkill on itself.
    const helper: ChildSpec = {
      name: `taskkill for ${name}`, file, args, options: { stdio: ['ignore', 'ignore', 'pipe'] },
    };
    const owned = ownChild(helper, { ...phases, workBy: phases.hardBy }, false);
    cutOff = owned.cutOff;
    return owned.handle.result;
  };
  return { invoke, dispose: () => cutOff?.() };
}

function killActions(child: ChildProcess, name: string, phases: ChildPhases, tree: boolean) {
  let exited = false;
  let forcedDirectly = false;
  const taskkill = managedTaskkill(name, phases);
  const fallback = () => {
    if (!forcedDirectly && !exited && child.pid !== undefined) {
      forcedDirectly = true;
      captureError(`direct signal for ${name}`, () => { child.kill('SIGKILL'); });
    }
  };
  return {
    exited: () => { exited = true; },
    disposeHelper: taskkill.dispose,
    fallback,
    async hard() {
      if (!tree) {
        fallback();
        return null;
      }
      if (child.pid === undefined || (exited && process.platform === 'win32')) return null;
      return killTree(child.pid, taskkill.invoke);
    },
    request(mode: Exclude<StopMode, 'hard'>) {
      if (exited || child.pid === undefined) return;
      if (mode === 'provider-host' && child.connected) send(child, name, 'shutdown');
      else captureError(`signal for ${name}`, () => { child.kill(mode === 'sigint' ? 'SIGINT' : 'SIGTERM'); });
    },
  };
}

function ownChild(spec: ChildSpec, phases: ChildPhases, tree: boolean) {
  const child = launch(spec, tree);
  const output = childOutput(child.stdout, child.stderr, spec.onOutput);
  const actions = killActions(child, spec.name, phases, tree);
  const message = (value: unknown) => spec.onMessage?.(value);
  const ladder = watchChild<ChildResult>(spec.name, phases, {
    ...actions,
    captured() {
      const { stdout, stderr } = output.read();
      return [stdout, stderr].filter(Boolean).map((text) => `\n${text}`).join('');
    },
    dispose() {
      actions.disposeHelper();
      output.detach();
      child.off('message', message);
      child.off('exit', actions.exited);
      child.off('close', closed);
      if (child.connected) captureError(`disconnecting ${spec.name}`, () => child.disconnect());
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
    },
  });
  function closed(code: number | null, signal: NodeJS.Signals | null) {
    ladder.close({ code, signal, ...output.read() });
  }
  child.on('error', (error) => {
    if (child.pid === undefined) ladder.error(error);
    else noted(error, `a process error from ${spec.name}`);
  });
  child.stdin?.on('error', (error) => noted(error, `writing to ${spec.name}`));
  child.once('exit', actions.exited);
  child.once('close', closed);
  child.on('message', message);
  ladder.arm();
  const handle = {
    pid: child.pid,
    result: ladder.result,
    write: (text: string) => child.stdin?.write(text),
    end(text?: string) { child.stdin?.end(text); },
    send: (value: Parameters<ChildProcess['send']>[0]) => send(child, spec.name, value),
    stop: (mode: StopMode, name = spec.name, cause?: unknown) => ladder.stop(mode, name, cause),
  } as const;
  return { handle, cutOff: () => ladder.cutOffHelper() };
}

/** Admit before the syscall and bind observations before exposing fixture I/O. */
export function startChild(spec: ChildSpec) {
  const phases = admitChild(spec.name);
  return ownChild(spec, phases, true).handle;
}

export function runChild(spec: ChildSpec & { input?: string }): Promise<ChildResult> {
  try {
    const child = startChild(spec);
    child.end(spec.input);
    return child.result;
  } catch (error) {
    return Promise.reject(error);
  }
}

export type ProofHostHandoff = Readonly<{ pid: number; start: string }>;

function linuxHostStart(pid: number) {
  const stat = linuxStat(pid);
  return stat?.state === 'Z' ? null : stat?.start ?? null;
}

function hostIdentityLookup(name: string, phases: ChildPhases, pid: number) {
  let pending: ReturnType<typeof ownChild> | undefined;
  let inFlight: Promise<string | null> | undefined;
  async function readCommand(by: number) {
    const command = startTimeCommand(pid, process.platform as Exclude<NodeJS.Platform, 'linux'>);
    const timeout = Math.min(by, phases.clock.now() + command.timeout);
    if (!waitBefore(phases.clock, timeout)) throw new Error(`No identity lookup time remains for ${name}`);
    const child = ownChild({ ...command, name: `${name} identity` }, {
      ...phases, workBy: timeout, hardBy: timeout,
    }, false);
    pending = child;
    try {
      const { code, signal, stdout, stderr } = await child.handle.result;
      if (code === 0) return startTimeOutput(stdout);
      if (command.foundNoProcess({ status: code, stderr })) return null;
      throw new Error(`Identity lookup for ${name} exited with ${code ?? signal}: ${stderr}`);
    } finally {
      pending = undefined;
    }
  }
  async function start(by: number) {
    if (process.platform === 'linux') return linuxHostStart(pid);
    inFlight ??= readCommand(by).finally(() => { inFlight = undefined; });
    return inFlight;
  }
  return { start, dispose: () => pending?.cutOff() };
}

function signalProofHost(pid: number, signal: NodeJS.Signals): Error | null {
  try {
    process.kill(pid, signal);
    return null;
  } catch (error) {
    if (isKind(error, 'ESRCH')) return null;
    return chained(`Could not send ${signal} to the detached proof host`, error);
  }
}

function checkedHostSignals(
  handoff: ProofHostHandoff, name: string, phases: ChildPhases, ended: () => void,
) {
  const { pid } = handoff;
  const lookup = hostIdentityLookup(name, phases, pid);
  const taskkill = managedTaskkill(name, phases);
  let stopped = false;
  let forced = false;
  const timeLeft = (by: number) => !stopped && waitBefore(phases.clock, by) !== undefined;
  const same = async (by: number) => await lookup.start(by) === handoff.start;

  function direct(signal: NodeJS.Signals) {
    return signalProofHost(pid, signal);
  }

  return {
    same,
    async hard() {
      forced = true;
      if (!await same(phases.hardBy)) {
        ended();
        return null;
      }
      if (!timeLeft(phases.hardBy)) return new Error(`No hard delivery time for ${name}`);
      if (process.platform !== 'win32') return direct('SIGKILL');
      const error = await killTree(pid, taskkill.invoke);
      if (error && timeLeft(phases.hardBy) && await same(phases.hardBy) && timeLeft(phases.hardBy)) {
        const failure = direct('SIGKILL');
        if (failure) noted(failure, `direct signal for ${name}`);
      }
      return error;
    },
    fallback() {
      // No signal at cutoff without a fresh, bounded identity check.
    },
    request() {
      void same(phases.workBy).then((current) => {
        if (!current) {
          ended();
        } else if (!forced && timeLeft(phases.workBy)) {
          const failure = direct('SIGTERM');
          if (failure) noted(failure, `requesting shutdown of ${name}`);
        }
      }, (error) => noted(error, `requesting shutdown of ${name}`));
    },
    dispose() {
      stopped = true;
      lookup.dispose();
      taskkill.dispose();
    },
    captured: () => '',
  };
}

/** Stop only the detached host that provided this fixture's handoff. A verified PID is not a verified group. */
export async function stopDetachedProofHost(handoff: ProofHostHandoff, name: string) {
  if (!Number.isSafeInteger(handoff.pid) || handoff.pid <= 0 || !handoff.start) {
    throw new Error(`Invalid process identity for ${name}`);
  }
  const phases = approvedChildPhases(name);
  let stopped = false;
  let cancelCheck = () => {};
  const actions = checkedHostSignals(handoff, name, phases, () => ladder.close(true));
  const ladder = watchChild<boolean>(name, phases, {
    ...actions,
    dispose() {
      stopped = true;
      cancelCheck();
      actions.dispose();
    },
  });
  async function checkExit() {
    if (stopped || !waitBefore(phases.clock, phases.hardBy)) return;
    if (!await actions.same(phases.hardBy)) ladder.close(true);
    else if (!stopped) cancelCheck = phases.clock.schedule(confirmExit, 50);
  }
  function confirmExit() {
    void checkExit().catch((error) => noted(error, `confirming exit of ${name}`));
  }
  const stop = ladder.stop('proof-host', name);
  confirmExit();
  await stop;
}
