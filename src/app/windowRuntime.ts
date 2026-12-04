import { ok } from '../domain/result';
import { bindFolderRuntime } from './folderReplacement';
import { initializeKeptImports } from './keptImports';
import { initializeKeptText, saveKeptDrafts } from './keptText';
import type { Store } from './store';
import { checkpointWindow, checkpointWindowDrafts } from './windowCheckpoint';
import { bindWindowLifecycle, watchConnectionClock } from './windowLifecycle';
import { retireWindowCatalog, windowCatalog } from './windowCatalog';
import { followRailPreferences } from './railPreferences';
import type { KeptImports } from '../ports';

export interface RetainedWindowReads {
  localError?: string;
  warnings(): Promise<readonly string[]>;
}

interface RuntimeOptions {
  imports: KeptImports;
  retained?: RetainedWindowReads;
  openingHash?: string;
  desktop?: { active(): boolean; freeze(frozen: boolean): void };
}

export function prepareWindowRuntime(store: Store, options: RuntimeOptions) {
  const stops: (() => void)[] = [];
  let flushFields: () => boolean;
  let initialization: Promise<void> | undefined;
  let unattended: Promise<void> | undefined;
  const checkpoint = () => checkpointWindowDrafts(flushFields);
  const acknowledge = () => checkpointWindow(flushFields);
  const pagehide = (persisted: boolean) => {
    // IndexedDB can still be committing when the browser leaves the event.
    void checkpoint().imports;
    if (persisted) return;
    store.closing();
    retireWindowCatalog(store);
    for (const stop of stops.splice(0)) stop();
  };
  const own = (...stop: (() => void)[]) => { stops.push(...stop); };
  bindWindowLifecycle(store, {
    initialize: () => initialization ??= initialize(),
    beforeBoot: () => unattended ??= start(),
    hidden: saveKeptDrafts,
    pagehide,
    checkpoint: acknowledge,
  });

  async function start() {
    const result = await windowCatalog(store).dispatch({ name: 'StartWindowUnattended', input: {} });
    if (!result.ok) store.toast(result.error.message, 'warn');
    else if (options.openingHash !== undefined) own(followRailPreferences(store, options.openingHash));
  }

  async function initialize() {
    initializeKeptText(store.services.local);
    const { imports, retained, desktop } = options;
    initializeKeptImports(retained ? await readRetained(store, imports, retained) : imports);
    const [fields, drafts] = await Promise.all([import('./fieldDrafts'), import('./startKeepingDrafts')]);
    flushFields = fields.flushFieldDrafts;
    if (desktop) bindFolderRuntime(store, {
      ...desktop, checkpoint: acknowledge, pendingFields: fields.pendingFieldSaves,
    });
    const result = await drafts.startKeepingDrafts(store);
    if (!result.ok) store.toast(result.error.message, 'warn');
    else own(store.watchSignIn(), watchConnectionClock(store));
  }

  return own;
}

async function readRetained(store: Store, imports: KeptImports, retained: RetainedWindowReads): Promise<KeptImports> {
  const parts = await imports.read(() => {});
  const reload = (message: string) => {
    const action = store.localNotice('Reload', () => ok({ kind: 'reloadWindow' }), 'window');
    store.toast(message, 'warn', action, 'stays');
  };
  if (retained.localError) reload(retained.localError);
  if (typeof parts === 'string') reload('The kept imports could not be read');
  for (const warning of await retained.warnings()) store.toast(warning, 'warn', undefined, 'stays');
  return { ...imports, read: async () => parts };
}
