import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  ChildProcess, execFile, execFileSync, fork, type ForkOptions, spawn, type SpawnOptions,
  spawnSync, type SpawnSyncOptions, type SpawnSyncReturns,
} from 'node:child_process';
import type { ToolExecFile } from '../src/backend/toolProcess';
import { chained, expected, isKind } from '../src/domain/errors';
import { noted } from '../src/ports/errorNotes';
import {
  admitChild, approvedChildPhases, type ChildPhases, type StopMode, waitBefore, watchChild,
} from './processChildLadder';
import { childOutput, type OutputObserver } from './processChildOutput';
import { linuxStat, startTimeCommand, startTimeOutput } from '../src/backend/processIdentity';
import { type InvokeTaskkill, killTree } from '../src/backend/officeProcess';
import {
  nativeOwnedHandleSignal, nativeOwnedLaunch, nativeOwnedPidSignal, nativeOwnedSync,
} from './processChildGuardOwner';
import { captureOwnedGroup } from './processChildGuardGroup';
import { onTestFinished } from 'vitest';

type Launch = {
  name: string;
  file: string;
  args?: readonly string[];
  onOutput?: OutputObserver;
  onMessage?: (message: unknown) => void;
  stopTarget?: 'handle';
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

function launch<T>(
  spec: ChildSpec, phases: ChildPhases, group: boolean, attach: (child: ChildProcess) => T, cleanup: boolean,
): T {
  const workLeft = () => waitBefore(phases.clock, phases.workBy) !== undefined;
  const args = [...spec.args ?? []];
  const topology = { windowsHide: true, detached: group && process.platform !== 'win32' };
  try {
    if (spec.kind === 'fork') {
      const options = { silent: true, ...spec.options, ...topology };
      return nativeOwnedLaunch('fork', spec.file, args, options, phases, attach, workLeft, cleanup)
        ?? attach(fork(spec.file, args, options));
    }
    const options = { ...spec.options, ...topology };
    return nativeOwnedLaunch('spawn', spec.file, args, options, phases, attach, workLeft, cleanup)
      ?? attach(spawn(spec.file, args, options));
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
    const owned = ownChild(helper, { ...phases, workBy: phases.hardBy }, false, true);
    cutOff = owned.cutOff;
    return owned.handle.result;
  };
  return { invoke, dispose: () => cutOff?.() };
}

function signalHandle(child: ChildProcess, signal: NodeJS.Signals) {
  if (child instanceof ChildProcess && nativeOwnedHandleSignal(child, constants.signals[signal])) return;
  child.kill(signal);
}

function killActions(child: ChildProcess, name: string, phases: ChildPhases, tree: boolean) {
  let exited = false;
  let forcedDirectly = false;
  const taskkill = managedTaskkill(name, phases);
  const group = tree ? captureOwnedGroup(child) : undefined;
  const fallback = () => {
    if (!forcedDirectly && !exited && child.pid !== undefined) {
      forcedDirectly = true;
      captureError(`direct signal for ${name}`, () => { signalHandle(child, 'SIGKILL'); });
    }
  };
  return {
    exited: () => { exited = true; },
    disposeHelper: taskkill.dispose,
    fallback,
    async hard(handleOnly: boolean) {
      if (handleOnly || !tree) {
        fallback();
        return null;
      }
      if (child.pid === undefined || (exited && process.platform === 'win32')) return null;
      if (group) return group();
      return killTree(child.pid, taskkill.invoke);
    },
    request(mode: Exclude<StopMode, 'hard' | 'hard-handle'>) {
      if (exited || child.pid === undefined) return;
      if (mode === 'provider-host' && child.connected) send(child, name, 'shutdown');
      else captureError(`signal for ${name}`, () => { signalHandle(child, mode === 'sigint' ? 'SIGINT' : 'SIGTERM'); });
    },
  };
}

function ownChild(spec: ChildSpec, phases: ChildPhases, tree: boolean, cleanup = false) {
  return launch(spec, phases, tree, (child) => observeChild(child, spec, phases, tree, true), cleanup);
}

function observeChild(
  child: ChildProcess, spec: Pick<ChildSpec, 'name' | 'onOutput' | 'onMessage'>,
  phases: ChildPhases, tree: boolean, arm: boolean, confirm: 'close' | 'exit' = 'close',
  attached?: (child: ChildProcess) => void, captureOutput = true,
) {
  let output: ReturnType<typeof childOutput> | undefined;
  const readOutput = () => output?.read() ?? { stdout: '', stderr: '' };
  const actions = killActions(child, spec.name, phases, tree);
  const message = (value: unknown) => spec.onMessage?.(value);
  const ladder = watchChild<ChildResult>(spec.name, phases, {
    ...actions,
    captured() {
      const { stdout, stderr } = readOutput();
      return [stdout, stderr].filter(Boolean).map((text) => `\n${text}`).join('');
    },
    dispose() {
      actions.disposeHelper();
      output?.detach();
      child.off('message', message);
      child.off('exit', exited);
      child.off('close', closed);
      if (child.connected) captureError(`disconnecting ${spec.name}`, () => child.disconnect());
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
    },
  });
  function closed(code: number | null, signal: NodeJS.Signals | null) {
    ladder.close({ code, signal, ...readOutput() });
  }
  function exited(code: number | null, signal: NodeJS.Signals | null) {
    actions.exited();
    if (confirm === 'exit') closed(code, signal);
    else ladder.launcherExited();
  }
  child.on('error', (error) => {
    if (child.pid === undefined) ladder.error(error);
    else noted(error, `a process error from ${spec.name}`);
  });
  child.stdin?.on('error', (error) => noted(error, `writing to ${spec.name}`));
  child.once('exit', exited);
  child.once('close', closed);
  child.on('message', message);
  if (arm) ladder.arm();
  try {
    output = captureOutput ?
      childOutput(child.stdout, child.stderr, spec.onOutput, () => ladder.stdoutReceived()) : undefined;
    attached?.(child);
  } catch (error) {
    // Attachment has already enrolled the original child. Reap through that same ladder.
    void ladder.stop('hard', spec.name, error).catch((cleanup) => noted(cleanup, `reaping ${spec.name}`));
    throw error;
  }
  return { handle: childHandle(child, spec.name, ladder), cutOff: () => ladder.cutOffHelper() };
}

function childHandle(
  child: ChildProcess, name: string, ladder: ReturnType<typeof watchChild<ChildResult>>,
) {
  return {
    pid: child.pid,
    result: ladder.result,
    input: child.stdin,
    get connected() { return child.connected; },
    get exitCode() { return child.exitCode; },
    get signalCode() { return child.signalCode; },
    get pipesDestroyed() { return child.stdio.every((stream) => !stream || stream.destroyed); },
    write: (text: string) => child.stdin?.write(text),
    end(text?: string) { child.stdin?.end(text); },
    send: (value: Parameters<ChildProcess['send']>[0]) => send(child, name, value),
    stop: (mode: StopMode, stopName = name, cause?: unknown) => ladder.stop(mode, stopName, cause),
  } as const;
}

/** Forward a real fork at a test-side transport seam, keeping its exact Node handle. */
export function forwardOwnedFork(
  file: string | URL, args: readonly string[], options: ForkOptions, attached?: (child: ChildProcess) => void,
  observe = true,
): ChildProcess {
  const name = `forwarded fork of ${file}`;
  const phases = admitChild(name);
  const target = typeof file === 'string' ? file : fileURLToPath(file);
  const original = nativeOwnedLaunch('fork', target, [...args], options, phases, (child) => {
    if (observe) observeChild(child, { name }, phases, false, true, 'exit', attached);
    else attached?.(child);
    return child;
  }, () => waitBefore(phases.clock, phases.workBy) !== undefined, false);
  if (!original) throw new Error('Forwarded fork requires the native test child owner');
  return original;
}

/** Preserve the real handle and stdio for code that observes launcher events. */
export function forwardOwnedSpawn(
  file: string, args: string[], options: SpawnOptions, confirm: 'exit' | 'close' = 'close',
  attachOwner?: (child: ChildProcess) => void,
): ChildProcess {
  const name = `forwarded spawn of ${file}`;
  const phases = admitChild(name);
  const attach = (child: ChildProcess) => {
    if (attachOwner) attachOwner(child);
    else observeChild(child, { name }, phases, options.detached === true, true, confirm);
    return child;
  };
  return nativeOwnedLaunch('spawn', file, args, options, phases, attach,
    () => waitBefore(phases.clock, phases.workBy) !== undefined, false) ?? attach(spawn(file, args, options));
}

/** Keep Node's execFile pipes and diagnostics. Output can contain host key material. */
export const forwardOwnedExecFile: ToolExecFile = (file, args, options, done) => {
  const name = `forwarded execFile of ${file}`;
  const phases = admitChild(name);
  return nativeOwnedLaunch('spawn', file, args, options, phases, (child) => {
    // Node's abort, timeout and maxBuffer all call kill on this exact ChildProcess.
    child.kill = (signal = 'SIGTERM') => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return false;
      return killExecFileChild(child, signal);
    };
    observeChild(child, { name }, phases, false, true, 'close', undefined, false);
    return child;
  }, () => waitBefore(phases.clock, phases.workBy) !== undefined, false, done)
    ?? execFile(file, args, options, done);
};

function killExecFileChild(child: ChildProcess, signal: NodeJS.Signals | number): boolean {
  const delivery = typeof signal === 'number' ? signal : constants.signals[signal];
  try {
    if (!nativeOwnedHandleSignal(child, delivery)) return false;
    Object.assign(child, { killed: true });
    return true;
  } catch (error) {
    // Like ChildProcess.kill, an already-ended handle was not stopped by this call.
    if (!isKind(error, 'ESRCH')) throw error;
    expected(error, 'ESRCH');
    return false;
  }
}

export function signalOwnedChild(child: ChildProcess, signal: NodeJS.Signals): boolean {
  return nativeOwnedHandleSignal(child, constants.signals[signal]) || child.kill(signal);
}

/** Deliver to a PID after the caller has checked that it still belongs to its fixture. */
export function signalOwnedPid(pid: number, signal: NodeJS.Signals): boolean {
  return nativeOwnedPidSignal(pid, constants.signals[signal]) || process.kill(pid, signal);
}

/** Admit before the syscall and bind observations before exposing fixture I/O. */
export function startChild(spec: ChildSpec) {
  const phases = admitChild(spec.name);
  return ownChild(spec, phases, spec.stopTarget !== 'handle').handle;
}

/** Emergency cleanup on the original production handle, only after the test has observed production behavior. */
export function reapAtTestEnd(child: ChildProcess, name: string, confirm: 'close' | 'exit' = 'close') {
  const phases = approvedChildPhases(name);
  // The spy does not establish ownership of a process group. Signal only the original handle.
  const { handle } = observeChild(child, { name }, phases, false, false, confirm);
  onTestFinished(() => handle.stop('hard'));
  return handle;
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

type SyncOptions = Pick<
  SpawnSyncOptions, 'cwd' | 'env' | 'input' | 'encoding' | 'stdio' | 'maxBuffer' | 'windowsHide'
> & { timeout: number };

/** Run one direct leaf with a native timeout, since owner timers cannot run during a synchronous wait. */
export function runSync(
  file: string, args: readonly string[], options: SyncOptions & { encoding: 'utf8' },
): SpawnSyncReturns<string>;
export function runSync(
  file: string, args: readonly string[], options: SyncOptions,
): SpawnSyncReturns<string | Buffer>;
export function runSync(file: string, args: readonly string[], options: SyncOptions) {
  return ownedSync(file, args, options, (argv, prepared) => spawnSync(file, argv, prepared));
}

/** Keep Node's original synchronous error and stdio contract for application callers. */
export function forwardOwnedExecFileSync(
  file: string, args: string[], options: SyncOptions & { encoding: 'utf8' },
): string {
  return ownedSync(file, args, options, (argv, prepared) => execFileSync(file, argv, {
    ...prepared, encoding: options.encoding,
  }));
}

function ownedSync<T>(
  file: string, args: readonly string[], options: SyncOptions, call: (argv: string[], options: SpawnSyncOptions) => T,
): T {
  const { timeout: requested, ...nativeOptions } = options;
  if (!Number.isSafeInteger(requested) || requested < 1) throw new TypeError('Expected a positive sync timeout');
  const phases = admitChild(file);
  const remaining = waitBefore(phases.clock, phases.workBy);
  if (remaining === undefined) throw new Error(`No synchronous process work time remains for ${file}`);
  const bounded: SpawnSyncOptions = {
    ...nativeOptions, timeout: Math.min(requested, remaining), killSignal: 'SIGKILL',
  };
  return nativeOwnedSync(file, [...args], bounded, call);
}

/** The throwing form for callers that need the command output or its exact failure. */
export function runSyncOutput(
  file: string, args: readonly string[], options: SyncOptions & { encoding: 'utf8' },
): string;
export function runSyncOutput(file: string, args: readonly string[], options: SyncOptions): Buffer;
export function runSyncOutput(file: string, args: readonly string[], options: SyncOptions): string | Buffer {
  const result = runSync(file, args, options);
  if (result.status !== 0 || result.error) {
    const error = result.error ?? new Error(`Command failed: ${[file, ...args].join(' ')}\n${result.stderr ?? ''}`);
    throw Object.assign(error, result, { cmd: [file, ...args].join(' ') });
  }
  return result.stdout;
}

export type ProofHostHandoff = Readonly<{ pid: number; start: string }>;

function linuxHostStart(pid: number) {
  try {
    const stat = linuxStat(pid);
    return stat?.state === 'Z' ? null : stat?.start ?? null;
  } catch (error) {
    // Linux can open /proc/<pid>/stat just before the host exits, then report ESRCH when reading it.
    if (!isKind(error, 'ESRCH')) throw error;
    noted(error, 'reading the identity of an exited detached host');
    return null;
  }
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
    }, false, true);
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

/** Capture an identity during bounded discovery, before the fixture registers a stop obligation. */
export async function proofHostStart(pid: number, name: string) {
  const phases = admitChild(name);
  return hostIdentityLookup(name, phases, pid).start(phases.workBy);
}

function signalProofHost(pid: number, signal: NodeJS.Signals): Error | null {
  try {
    if (!nativeOwnedPidSignal(pid, constants.signals[signal])) process.kill(pid, signal);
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

  return {
    same,
    async hard() {
      forced = true;
      if (!await same(phases.hardBy)) {
        ended();
        return null;
      }
      if (!timeLeft(phases.hardBy)) return new Error(`No hard delivery time for ${name}`);
      if (process.platform !== 'win32') return signalProofHost(pid, 'SIGKILL');
      const error = await killTree(pid, taskkill.invoke);
      if (error && timeLeft(phases.hardBy) && await same(phases.hardBy) && timeLeft(phases.hardBy)) {
        const failure = signalProofHost(pid, 'SIGKILL');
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
          const failure = signalProofHost(pid, 'SIGTERM');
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
export const stopDetachedProofHost = (handoff: ProofHostHandoff, name: string) =>
  stopDetachedHost(handoff, name, 'proof-host');

export const stopDetachedProviderHost = (handoff: ProofHostHandoff, name: string) =>
  stopDetachedHost(handoff, name, 'provider-host');

export const stopLifecycleHost = (handoff: ProofHostHandoff, name: string) =>
  stopDetachedHost(handoff, name, 'hard');

async function stopDetachedHost(handoff: ProofHostHandoff, name: string, mode: Exclude<StopMode, 'sigint'>) {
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
  const stop = ladder.stop(mode, name);
  confirmExit();
  await stop;
}
