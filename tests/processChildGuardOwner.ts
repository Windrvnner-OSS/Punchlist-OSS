import type { ChildProcess, ForkOptions, SpawnOptions } from 'node:child_process';
import { getSystemErrorName } from 'node:util';
import type { ChildPhases } from './processChildLadder';
import { currentProcessEntry, type ProcessEntry } from './setup/processLaunchContext';

type LaunchOperation = 'spawn' | 'fork';
type Request = {
  operation: LaunchOperation | 'handleKill' | 'pidKill' | 'debug';
  target: string | number;
  signal?: number;
  child?: ChildProcess;
  token?: object;
};
type Facade = {
  takeViolation(): (Error & { code: string }) | undefined;
  registerOwner(admit: (request: Request) => Intent | undefined, attach: (intent: Intent, child: ChildProcess) => void):
    void;
  spawnOwned(file: string, args: string[], options: SpawnOptions, token: object): ChildProcess;
  forkOwned(file: string, args: string[], options: ForkOptions, token: object): ChildProcess;
  killOwned(child: ChildProcess, signal: number): number;
  pidOwned(pid: number, signal: number, child?: ChildProcess): number;
};
type Launch = {
  operation: LaunchOperation;
  target: string;
  token: object;
  phases: ChildPhases;
  entry: ProcessEntry | undefined;
  workLeft(): boolean;
  attach(child: ChildProcess): void;
};
type Delivery = { operation: 'handleKill' | 'pidKill'; target: number; signal: number; child?: ChildProcess };
type Intent = Launch | Delivery;
type Owner = {
  launch(intent: Launch, args: string[], options: ForkOptions): void;
  handle(child: ChildProcess, pid: number, signal: number): number;
  pid(target: number, signal: number, child?: ChildProcess): number;
};
const facadeKey = Symbol.for('punchlist.testChildOwnership.facade');
const ownerKey = Symbol.for('punchlist.testChildOwnership.owner');
const facade = (): Facade | undefined => Reflect.get(process, facadeKey);
const owner = (): Owner | undefined => Reflect.get(process, ownerKey);

export const hasNativeTestChildOwner = () => owner() !== undefined;
export const takeChildOwnershipViolation = () => facade()?.takeViolation();

export function bindTestChildOwner() {
  const installed = facade();
  if (!installed || owner()) return;
  let pending: Intent | undefined;
  function admit(request: Request) {
    const intent = pending;
    if (!intent || request.operation !== intent.operation || request.target !== intent.target) return undefined;
    if ('attach' in intent) {
      if (request.token !== intent.token || intent.entry !== currentProcessEntry()) return undefined;
      if (!intent.workLeft()) return undefined;
    } else if (intent.child !== request.child || intent.signal !== request.signal) {
      return undefined;
    }
    pending = undefined;
    return intent;
  }
  function attach(intent: Intent, child: ChildProcess) {
    if (!('attach' in intent)) throw new Error('Missing launch admission for the original child');
    intent.attach(child);
  }
  installed.registerOwner(admit, attach);
  const native = installed;
  function run<T>(intent: Intent, command: () => T): T {
    const before = pending;
    pending = intent;
    try {
      return command();
    } finally {
      pending = before;
    }
  }
  const bridge: Owner = {
    launch(intent, args, options) {
      const command = intent.operation === 'spawn' ? native.spawnOwned : native.forkOwned;
      run(intent, () => command(intent.target, args, options, intent.token));
    },
    handle(child, target, signal) {
      return run({ operation: 'handleKill', target, child, signal }, () => native.killOwned(child, signal));
    },
    pid(target, signal, child) {
      return run({ operation: 'pidKill', target, child, signal }, () => native.pidOwned(target, signal, child));
    },
  };
  Object.defineProperty(process, ownerKey, { value: Object.freeze(bridge) });
}

export function nativeOwnedLaunch<T>(
  operation: LaunchOperation, file: string, args: string[], options: ForkOptions, phases: ChildPhases,
  attach: (child: ChildProcess) => T, workLeft: () => boolean, cleanup: boolean,
): T | undefined {
  const bridge = owner();
  if (!bridge) return undefined;
  const entry = currentProcessEntry();
  if (!cleanup && !entry?.approved) throw new Error('Missing approved process entry for ' + file);
  const token = {};
  let outcome: { value: T } | undefined;
  const intent: Launch = {
    operation, target: file, token, phases, entry, workLeft,
    attach(child) {
      outcome = { value: attach(child) };
    },
  };
  bridge.launch(intent, args, options);
  if (!outcome) throw new Error('Owned launch returned before attaching ' + file);
  return outcome.value;
}

export function nativeOwnedHandleSignal(child: ChildProcess, signal: number): boolean {
  const bridge = owner();
  if (!bridge) return false;
  if (child.pid === undefined) return true;
  const status = bridge.handle(child, child.pid, signal);
  if (status !== 0) throwSignalError(status);
  return true;
}

export function nativeOwnedPidSignal(target: number, signal: number, child?: ChildProcess): boolean {
  const bridge = owner();
  if (!bridge) return false;
  const status = bridge.pid(target, signal, child);
  if (status !== 0) throwSignalError(status);
  return true;
}

function throwSignalError(status: number): never {
  const code = getSystemErrorName(status);
  throw Object.assign(new Error(`kill ${code}`), { code, errno: status, syscall: 'kill' });
}
