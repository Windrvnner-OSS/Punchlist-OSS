import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../domain/result';
import { startUnattended } from './unattended';
import { folderReplacementPending } from './folderReplacement';
import { followCopies, keepAttachments } from './attachments';
import { initializeComposerDrafts } from './conversations';
import { initializeResponseMergeDrafts, keepResolvedMerges } from './drafting';
import type { ActionOutcome } from './dispatchCatalog';
import { renameKept } from './keptText';
import type { WindowDealOperation } from './actions/windowDealOperations';
import type { Store } from './store';

/** Start after reading local storage. A recovered copy keeps its unsent attachments and text (#117). */
function installKeepingDrafts(store: Store, fields: typeof import('./fieldDrafts')): () => void {
  const { handFieldText, staleKept } = fields;
  initializeComposerDrafts();
  initializeResponseMergeDrafts();
  const stopAttachments = keepAttachments(store);
  const stopCopies = followCopies(store);
  const stopRenames = store.onRenamed((ids) => renameKept(ids, staleKept));
  const stopMerges = keepResolvedMerges(store, handFieldText);
  return () => {
    stopMerges();
    stopRenames();
    stopCopies();
    stopAttachments();
  };
}

type LoadRoute = (request: Extract<WindowDealOperation, { name: 'LoadDeal' }>) => Promise<Result<ActionOutcome>>;

/** Open the deal when a ready window navigates to it. The host has no window route. */
function followDealRoute(store: Store, load: LoadRoute): () => void {
  let stopped = false;
  let opened: string | undefined;
  async function open(dealId: string) {
    let pending = folderReplacementPending(store);
    while (pending && !stopped && opened === dealId) {
      await pending;
      pending = folderReplacementPending(store);
    }
    if (!stopped && opened === dealId) await load({ name: 'LoadDeal', input: { dealId, view: 'route' } });
  }
  const unsubscribe = store.subscribe((state) => {
    if (state.boot.stage !== 'ready') return;
    const dealId = (state.ui.route as { dealId?: string }).dealId;
    if (dealId === opened) return;
    opened = dealId;
    if (dealId) queueMicrotask(() => {
      if (!stopped) void store.track(open(dealId));
    });
  });
  return () => {
    stopped = true;
    unsubscribe();
  };
}

export const windowStartupRequest = z.strictObject({
  name: z.enum(['StartKeepingWindowDrafts', 'StartWindowUnattended']),
  input: z.strictObject({}),
});

export type WindowStartupRequest = z.input<typeof windowStartupRequest>;

type StartResult = Promise<Result<ActionOutcome>>;
const started = new WeakMap<Store, Map<WindowStartupRequest['name'], StartResult>>();

export function dispatchWindowStartup(
  store: Store, request: WindowStartupRequest, cleanup: (stop: () => void) => void,
  live: () => boolean, load: LoadRoute,
): StartResult {
  const installed = started.get(store) ?? new Map<WindowStartupRequest['name'], StartResult>();
  const pending = installed.get(request.name);
  if (pending) return pending;
  const forget = () => {
    if (installed.get(request.name) === start) installed.delete(request.name);
  };
  const start = installStartup(store, request, cleanup, live, load).then((result) => {
    if (!result.ok) forget();
    return result;
  }, (error: unknown) => {
    forget();
    throw error;
  });
  installed.set(request.name, start);
  started.set(store, installed);
  cleanup(forget);
  return start;
}

async function installStartup(
  store: Store, request: WindowStartupRequest, cleanup: (stop: () => void) => void,
  live: () => boolean, load: LoadRoute,
): StartResult {
  if (request.name === 'StartKeepingWindowDrafts') {
    const fields = await import('./fieldDrafts');
    if (!live()) return fail(notFound('Catalog session is no longer available'));
    cleanup(installKeepingDrafts(store, fields));
  } else {
    cleanup(startUnattended(store));
    cleanup(followDealRoute(store, load));
  }
  return ok({ kind: 'action', data: null });
}
