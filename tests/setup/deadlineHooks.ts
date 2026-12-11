// The Vitest import facade records deadlines and wraps the callable before fixture resolution.
import {
  afterAll as registerAfterAll, afterEach as registerAfterEach,
  aroundAll as registerAroundAll, aroundEach as registerAroundEach,
  beforeAll as registerBeforeAll, beforeEach as registerBeforeEach, TestRunner,
} from 'vitest';
import { atProcessEntry, type ProcessHookKind, processSite } from './processLaunchContext';
export * from 'vitest';

const teardownTimeout = Symbol.for('punchlist.teardownTimeout');
const cleanupTimeout = Symbol.for('VITEST_CLEANUP_TIMEOUT');
const aroundTimeout = Symbol.for('VITEST_AROUND_TIMEOUT');
export const hookMetadata = {
  afterAll: teardownTimeout, afterEach: teardownTimeout,
  beforeAll: cleanupTimeout, beforeEach: cleanupTimeout, aroundAll: aroundTimeout, aroundEach: aroundTimeout,
} as const;

// Vitest can reload the facade on isolation while the runner continues in the same worker.
const teardownDefault = Symbol.for('punchlist.teardownDefault');

export function readTeardownDefault(read: () => number) {
  Reflect.set(globalThis, teardownDefault, read);
}

type SuiteHook = Parameters<ReturnType<typeof TestRunner.getCurrentSuite<object>>['on']>[1];
function wrapHook(kind: ProcessHookKind, hook: SuiteHook, timeout?: number): SuiteHook {
  if (kind === 'afterAll' || kind === 'afterEach') {
    const readDefault: () => number = Reflect.get(globalThis, teardownDefault);
    Reflect.set(hook, teardownTimeout, timeout ?? readDefault());
  }
  const around = kind === 'aroundAll' || kind === 'aroundEach';
  // A proxy preserves Vitest's descriptors and symbols, including returned-cleanup metadata.
  const registered = new Proxy(hook, {
    apply(target, receiver, args) {
      return atProcessEntry(processSite(registered), (wrap) =>
        Reflect.apply(target, receiver, around ? [wrap(args[0]), ...args.slice(1)] : args));
    },
  });
  return registered;
}

type Registration = typeof registerAfterAll | typeof registerAfterEach | typeof registerAroundAll |
  typeof registerAroundEach | typeof registerBeforeAll | typeof registerBeforeEach;

function trackHook<Hook extends Registration>(register: Hook): Hook {
  return function (this: unknown, callback: Parameters<Hook>[0], timeout?: number) {
    const suite = TestRunner.getCurrentSuite();
    const on = suite.on;
    suite.on = (kind, ...hooks) => Reflect.apply(on, suite, [
      kind, ...hooks.map((hook) => wrapHook(kind, hook, timeout)),
    ]);
    try {
      return Reflect.apply(register, this, [callback, timeout]);
    } finally {
      suite.on = on;
    }
  } as Hook;
}

export const afterAll = trackHook(registerAfterAll);
export const afterEach = trackHook(registerAfterEach);
export const aroundAll = trackHook(registerAroundAll);
export const aroundEach = trackHook(registerAroundEach);
export const beforeAll = trackHook(registerBeforeAll);
export const beforeEach = trackHook(registerBeforeEach);
