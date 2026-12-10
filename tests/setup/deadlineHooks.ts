// The Vitest import facade records teardown deadlines while the registration still has them.
import { afterAll as registerAfterAll, afterEach as registerAfterEach, TestRunner } from 'vitest';
export * from 'vitest';

export const teardownTimeout = Symbol.for('punchlist.teardownTimeout');

// Vitest can reload the facade on isolation while the runner continues in the same worker.
const teardownDefault = Symbol.for('punchlist.teardownDefault');

/** Read the live config because a suite factory can change it after the file import. */
export function readTeardownDefault(read: () => number) {
  Reflect.set(globalThis, teardownDefault, read);
}

function trackTeardown<Hook extends typeof registerAfterAll | typeof registerAfterEach>(register: Hook): Hook {
  return function (this: unknown, callback: Parameters<Hook>[0], timeout?: number) {
    const suite = TestRunner.getCurrentSuite();
    const on = suite.on;
    suite.on = (name, ...hooks) => {
      const readDefault: () => number = Reflect.get(globalThis, teardownDefault);
      for (const hook of hooks) Reflect.set(hook, teardownTimeout, timeout ?? readDefault());
      Reflect.apply(on, suite, [name, ...hooks]);
    };
    try {
      Reflect.apply(register, this, [callback, timeout]);
    } finally {
      suite.on = on;
    }
  } as Hook;
}

export const afterAll = trackTeardown(registerAfterAll);
export const afterEach = trackTeardown(registerAfterEach);
