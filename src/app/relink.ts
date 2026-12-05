/**
 * Deal folders that are not where their deal records them, on this PC (decisions.md, data rooms).
 *
 * As the app opens, the backend looks for every deal's folders: where the deal records them, and else where folders located
 * on this PC before, or this person's profile, say they are; one found there with every document the same is used without
 * asking. A network drive can be slow to answer, so this is tried again quietly for the time the control file gives
 * (timings.folderWait), and only what is still missing then is said, once, in a notice.
 */
import type { Store } from './store';
import type { FolderSearch } from '../ports';
import { control } from '../control';
import { settled } from './settled';

/** how long to keep looking as the app opens, and how often; a copy tests may shorten */
export const FOLDER_TIMING = { wait: control.timings.folderWait, every: control.timings.folderRetryEvery };

const dealIds = (store: Store) => Object.keys(store.get().deals);
/** whether any folder is to be located: one missing, or one that reads as empty, which the Overview shows but no notice says */
const toLocate = (f: FolderSearch) => f.missing > 0 || (f.empty?.length ?? 0) > 0;
const said = (n: number) => `${n.toLocaleString('en-US')} deal folder${n === 1 ? ' isn’t' : 's aren’t'} on this PC`;
/** the notice showing about missing folders, so it is replaced rather than added to */
const notices = new WeakMap<Store, number>();

/** Ask where the folders are now and keep what is missing for the Overview. Null if the read failed. */
export async function lookAgain(store: Store): Promise<FolderSearch | null> {
  const r = await settled(() => store.services.docs.findFolders(dealIds(store)));
  if (!r.ok) return null;
  store.activity({ missingFolders: toLocate(r.value) ? r.value : null });
  if (!r.value.missing) notice(store, 0);
  return r.value;
}

/** After folders are placed: look again, so the Overview and the notice say what is still missing (#1739). */
export async function refreshMissingFolders(store: Store) {
  const now = await lookAgain(store);
  notice(store, now?.missing ?? store.get().ui.missingFolders?.missing ?? 0);
}

/** The notice that stays while folders are missing: shown again with the count now, or taken away at none. */
function notice(store: Store, missing: number) {
  const n = notices.get(store); if (n !== undefined) { store.dismissToast(n); notices.delete(store); }
  if (missing) {
    notices.set(store, store.toast(said(missing), 'warn', undefined, true));
  }
}

async function discoverFolders(store: Store, active: () => boolean, saveWake: (resume: () => void) => void) {
  const until = store.now() + FOLDER_TIMING.wait;
  while (active()) {
    const result = await settled(() => store.services.docs.findFolders(dealIds(store)));
    if (!active()) return;
    if (result.ok && !toLocate(result.value)) {
      store.activity({ missingFolders: null });
      return;
    }
    if (store.now() >= until) {
      if (result.ok) {
        store.activity({ missingFolders: result.value });
        notice(store, result.value.missing);
      }
      return;
    }
    await store.wait(FOLDER_TIMING.every, saveWake);
  }
}

/**
 * What the app does as it opens: once the store is ready, look for the deals' folders until none is missing or the wait is
 * over, then say what is still missing. Nothing is shown during the wait. Call once, before `store.boot()`; returns the function that stops it.
 */
export function lookForFolders(store: Store): () => void {
  let started = false;
  let stopped = false;
  let wake = () => {};
  const active = () => !stopped && !store.quiescing;
  const saveWake = (resume: () => void) => { wake = resume; };
  const start = () => {
    if (started) return;
    started = true;
    off();
    store.track(discoverFolders(store, active, saveWake));
  };
  const off = store.subscribe((s) => { if (s.boot.stage === 'ready' && !started) queueMicrotask(start); });
  if (store.get().boot.stage === 'ready') start();
  return () => {
    stopped = true;
    started = true;
    off();
    wake();
  };
}
