import { z } from 'zod';
import { scopedEntry, type CatalogScope } from './catalogPolicy';
import { fail, invalid, ok, type Result } from '../domain/result';
import type { Store } from './store';
import type { CatalogRequest } from './dispatchCatalog';

const empty = z.strictObject({});
function lifecycleAction(work: (store: Store) => void | Promise<void>) {
  return scopedEntry(['window'], empty, async (store: Store) => {
    await work(store);
    return ok(null);
  });
}

type WindowRuntime = {
  initialize(): Promise<void>;
  beforeBoot(): void;
  hidden(): void;
  pagehide(persisted: boolean): void;
  checkpoint(): boolean;
  own(stop: () => void): void;
};

const runtimes = new WeakMap<Store, WindowRuntime>();

export function bindWindowLifecycle(store: Store, runtime: WindowRuntime) {
  runtimes.set(store, runtime);
}

// #1739: The route-open observer uses the window's cleanup while its load remains in 4d-2.
export function ownWindowCleanup(store: Store, stop: () => void) {
  runtimes.get(store)?.own(stop);
}

const lifecycleActions = {
  InitializeWindow: lifecycleAction((store) => runtimes.get(store)?.initialize()),
  FocusWindow: lifecycleAction((store) => {
    store.touchCached();
    return store.refreshSync();
  }),
  WindowHidden: lifecycleAction((store) => runtimes.get(store)?.hidden()),
  PageHideWindow: scopedEntry(['window'], z.strictObject({ persisted: z.boolean() }), async (store: Store, input) => {
    runtimes.get(store)?.pagehide(input.persisted);
    return ok(null);
  }),
  BootWindow: lifecycleAction((store) => {
    runtimes.get(store)?.beforeBoot();
    return store.boot();
  }),
  RetryWindowBoot: lifecycleAction((store) => store.retryBoot()),
  ProbeWindow: lifecycleAction((store) => store.probeOnce()),
};

export type LifecycleRequest =
  | { name: Exclude<keyof typeof lifecycleActions, 'PageHideWindow'>; input: Record<string, never> }
  | { name: 'PageHideWindow'; input: { persisted: boolean } };

export type WindowCloseRequest = { name: 'FlushWindowClose'; input: Record<string, never> };

export function dispatchWindowClose(store: Store, request: WindowCloseRequest): Result<void> {
  if (request.name !== 'FlushWindowClose' || !empty.safeParse(request.input).success) {
    return fail(invalid('Invalid close action'));
  }
  const runtime = runtimes.get(store);
  if (runtime?.checkpoint() === true) return ok(undefined);
  return fail({ kind: 'failed', message: 'Your changes couldn’t be saved on this PC. Try closing again.' });
}

export function dispatchLocalExit(store: Store, request: CatalogRequest) {
  if (request.name === 'PageHideWindow' || request.name === 'WindowHidden') {
    return lifecycleActions[request.name]('window', store, request.input);
  }
}

export function dispatchLifecycle(scope: CatalogScope, store: Store, request: CatalogRequest) {
  if (!Object.hasOwn(lifecycleActions, request.name)) return;
  const action = lifecycleActions[request.name as keyof typeof lifecycleActions];
  return action(scope, store, request.input);
}

/** Keep elapsed connection times current even when the window has no other state changes. */
export function watchConnectionClock(store: Store) {
  const update = () => store.ui({ connectionNow: store.now() });
  update();
  return store.repeat(30_000, update);
}
