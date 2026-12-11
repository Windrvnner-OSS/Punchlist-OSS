import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

export type ProcessHookKind = 'beforeAll' | 'beforeEach' | 'afterAll' | 'afterEach' | 'aroundAll' | 'aroundEach';
export type ProcessSite = {
  kind: 'test' | ProcessHookKind;
  label: string;
  timeout: number;
  approved: boolean;
};

export type ProcessEntry = Readonly<ProcessSite & {
  phase: 'setup' | 'teardown' | 'body';
  enteredAt: number;
  outerBy: number;
}>;

type Scope = { entry?: ProcessEntry; open: boolean };
type Bridge = { entries: AsyncLocalStorage<Scope | undefined>; sites: WeakMap<object, ProcessSite> };
const key = Symbol.for('punchlist.processLaunchContext');
// The registered hook can come from an isolated instance of the Vitest import facade.
const bridge: Bridge = Reflect.get(globalThis, key) ?? {
  entries: new AsyncLocalStorage<Scope | undefined>(),
  sites: new WeakMap<object, ProcessSite>(),
};
Reflect.set(globalThis, key, bridge);

export const processSite = (target: object) => bridge.sites.get(target);
export const registerProcessSite = (target: object, site: ProcessSite) => bridge.sites.set(target, site);
export const currentProcessEntry = () => bridge.entries.getStore()?.entry;

const diagnosticKey = Symbol.for('punchlist.testChildOwnership.site');
Reflect.set(globalThis, diagnosticKey, () => {
  const entry = currentProcessEntry();
  return entry && `${entry.label} (${entry.phase})`;
});

function enter(site: ProcessSite, phase: ProcessEntry['phase']): ProcessEntry {
  const enteredAt = performance.now();
  return { ...site, phase, enteredAt, outerBy: enteredAt + site.timeout };
}

type Continue = (...args: unknown[]) => unknown;
type WrapContinuation = (run: Continue) => Continue;

function afterInner(scope: Scope, site: ProcessSite): WrapContinuation {
  return (run) => async function (this: unknown, ...args: unknown[]) {
    delete scope.entry;
    const value = await bridge.entries.run(undefined, () => Reflect.apply(run, this, args));
    if (scope.open) scope.entry = enter(site, 'teardown');
    return value;
  };
}

export async function atProcessEntry(
  site: ProcessSite | undefined, invoke: (wrap: WrapContinuation) => unknown,
) {
  if (!site) return bridge.entries.run(undefined, () => invoke((run) => run));
  const phase = site.kind.startsWith('around') ? 'setup' : 'body';
  const scope: Scope = { entry: enter(site, phase), open: true };
  try {
    return await bridge.entries.run(scope, () => invoke(afterInner(scope, site)));
  } finally {
    scope.open = false;
    delete scope.entry;
  }
}
