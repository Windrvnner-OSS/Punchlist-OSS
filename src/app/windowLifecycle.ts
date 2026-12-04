import { z } from 'zod';
import { actionParseFailure } from './action';
import { scopedEntry, windowActionEnvelope, type CatalogScope } from './catalogPolicy';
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
  beforeBoot(): Promise<void>;
  hidden(): void;
  pagehide(persisted: boolean): void;
  checkpoint(): boolean;
};

const runtimes = new WeakMap<Store, WindowRuntime>();

export function bindWindowLifecycle(store: Store, runtime: WindowRuntime) {
  runtimes.set(store, runtime);
}

const lifecycleActions = {
  InitializeWindow: lifecycleAction((store) => runtimes.get(store)?.initialize()),
  FocusWindow: lifecycleAction((store) => {
    store.touchCached();
    return store.refreshSync();
  }),
  LeaveWindowAddress: scopedEntry(['window'], z.strictObject({ address: z.string() }), async (store: Store, input) => {
    store.leftAddress(input.address);
    return ok(null);
  }),
  WindowHidden: lifecycleAction((store) => runtimes.get(store)?.hidden()),
  PageHideWindow: scopedEntry(['window'], z.strictObject({ persisted: z.boolean() }), async (store: Store, input) => {
    runtimes.get(store)?.pagehide(input.persisted);
    return ok(null);
  }),
  BootWindow: lifecycleAction(async (store) => {
    await runtimes.get(store)?.beforeBoot();
    return store.boot();
  }),
  RetryWindowBoot: lifecycleAction((store) => store.retryBoot()),
  ProbeWindow: lifecycleAction((store) => store.probeOnce()),
};

type EmptyLifecycleAction = Exclude<keyof typeof lifecycleActions, 'PageHideWindow' | 'LeaveWindowAddress'>;

export type LifecycleRequest =
  | { name: EmptyLifecycleAction; input: Record<string, never> }
  | { name: 'LeaveWindowAddress'; input: { address: string } }
  | { name: 'PageHideWindow'; input: { persisted: boolean } };

export type WindowCloseRequest = { name: 'FlushWindowClose'; input: Record<string, never> };

const closeEnvelope = z.strictObject({ name: z.literal('FlushWindowClose'), input: empty });

export function dispatchWindowClose(store: Store, request: WindowCloseRequest): Result<void> {
  if (!closeEnvelope.safeParse(request).success) {
    return fail(invalid('Invalid close action'));
  }
  const runtime = runtimes.get(store);
  if (runtime?.checkpoint() === true) return ok(undefined);
  return fail({ kind: 'failed', message: 'Your changes couldn’t be saved on this PC. Try closing again.' });
}

export function dispatchLocalExit(store: Store, request: CatalogRequest) {
  if (request.name === 'PageHideWindow' || request.name === 'WindowHidden') {
    const parsed = windowActionEnvelope.safeParse(request);
    if (!parsed.success) return actionParseFailure(parsed.error);
    return lifecycleActions[request.name]('window', store, parsed.data.input);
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
