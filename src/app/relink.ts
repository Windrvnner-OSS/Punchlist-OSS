/**
 * Deal folders that are not where their deal records them, on this PC (decisions.md, data rooms).
 *
 * As the app opens, the backend looks for every deal's folders: where the deal records them, and else where folders located
 * on this PC before, or this person's profile, say they are; one found there with every document the same is used without
 * asking. A network drive can be slow to answer, so this is tried again quietly for the time the control file gives
 * (timings.folderWait), and only what is still missing then is said, once, in a notice with Locate. Locate opens the
 * dialog that lists the top folders to point at: pointing at one places every folder under it, and what it teaches places
 * others too. Nothing is used until the person confirms with "Use these folders".
 */
import { noticeEffect } from './noticeIntents';
import type { Store } from './store';
import type { State } from './state';
import { folderDealIds, folderDealLabels, type FolderDealPlace } from './dealLabel';
import type { FolderSearch } from '../ports';
import { control } from '../control';
import { topsOf } from '../domain/relink';
import { startIndexing } from './indexing';
import { settled } from './settled';

/** how long to keep looking as the app opens, and how often; a copy tests may shorten */
export const FOLDER_TIMING = { wait: control.timings.folderWait, every: control.timings.folderRetryEvery };

const dealIds = (store: Store) => Object.keys(store.get().deals);
/** whether any folder is to be located: one missing, or one that reads as empty, which the Overview shows but no notice says */
const toLocate = (f: FolderSearch) => f.missing > 0 || (f.empty?.length ?? 0) > 0;
const said = (n: number) => `${n.toLocaleString('en-US')} deal folder${n === 1 ? ' isn’t' : 's aren’t'} on this PC`;
/** the notice showing about missing folders, so it is replaced rather than added to */
const notices = new WeakMap<Store, number>();

/** Ask the backend where the folders are now; keep what is missing for the Overview and the dialog. Null when it could not be asked. */
export async function lookAgain(store: Store): Promise<FolderSearch | null> {
  const r = await settled(() => store.services.docs.findFolders(dealIds(store)));
  if (!r.ok) return null;
  store.activity({ missingFolders: toLocate(r.value) ? r.value : null });
  if (!r.value.missing) notice(store, 0);
  return r.value;
}

/** The notice that stays while folders are missing, with Locate: shown again with the count now, or taken away at none. */
function notice(store: Store, missing: number) {
  const n = notices.get(store); if (n !== undefined) { store.dismissToast(n); notices.delete(store); }
  if (missing) {
    const locate = noticeEffect(store, 'Locate', 'local', () => openLocate(store));
    notices.set(store, store.toast(said(missing), 'warn', locate, true));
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

export function openLocate(store: Store) {
  store.ui({ locate: { located: [], busy: false, error: '' } });
  void lookAgain(store);
}

/** The dialog closes: what is still missing is said again, since pressing Locate took the notice away. */
export function closeLocate(store: Store) {
  store.ui({ locate: null });
  notice(store, store.get().ui.missingFolders?.missing ?? 0);
}

/** the top folders still to point at: what is missing, less what the folders pointed at so far have found */
function stillMissing(state: Pick<State, 'ui'>, located: FolderDealPlace[]) {
  const found = new Set(located.map((place) => `${place.dealId}\u0000${place.folder}`));
  const left = (state.ui.missingFolders?.tops ?? []).flatMap((top) => top.folders)
    .filter((folder) => !found.has(`${folder.dealId}\u0000${folder.folder}`));
  return topsOf(left);
}

/** why a top folder is still to be located: every folder under it opens empty, or it is not on this PC */
function whyMissing(folders: FolderDealPlace[], empty: FolderDealPlace[]) {
  const isEmpty = (f: FolderDealPlace) => empty.some((e) => e.dealId === f.dealId && e.folder === f.folder);
  return folders.every(isEmpty) ? 'Files not found' : 'Not found on this PC';
}

export function locateFoldersView(state: Pick<State, 'deals' | 'ui'>) {
  const located = state.ui.locate?.located ?? [];
  const places = located.flatMap((row) => row.places);
  const missing = stillMissing(state, places);
  const labels = folderDealLabels(state, [...missing.flatMap((top) => top.folders), ...places]);
  const dealsIn = (folders: FolderDealPlace[]) => folderDealIds(folders).map((id) => labels.get(id) ?? id);
  const empty = state.ui.missingFolders?.empty ?? [];
  return {
    found: places.length,
    missing: missing.map((row) => ({
      ...row, count: row.folders.length, deals: dealsIn(row.folders), why: whyMissing(row.folders, empty),
    })),
    located: located.map((row) => ({ ...row, count: row.places.length, deals: dealsIn(row.places) })),
  };
}

/** A person points `top` at a folder they pick on this PC; what it finds is listed, not yet used. */
export async function locate(store: Store, top: string) {
  const pick = store.services.fs.pickFolders; if (!pick) return;
  const chosen = await settled(() => pick());
  const set = (patch: Partial<NonNullable<ReturnType<Store['get']>['ui']['locate']>>) => {
    const dialog = store.get().ui.locate;
    if (dialog) store.ui({ locate: { ...dialog, ...patch } });
  };
  if (!chosen.ok) {
    set({ error: chosen.error.message });
    return;
  }
  if (!chosen.value.length) return;
  const picked = chosen.value[0];
  set({ busy: true, error: '' });
  const r = await settled(() => store.services.docs.locateTop(dealIds(store), top, picked));
  const l = store.get().ui.locate; if (!l) return;           // closed meanwhile
  if (!r.ok) { set({ busy: false, error: r.error.message }); return; }
  if (!r.value.length) { set({ busy: false, error: `None of the deal folders are in ${picked}` }); return; }
  set({ busy: false, located: [...l.located.filter((x) => x.top !== top), { top, picked, places: r.value }] });
}

/** "Use these folders": the places found are used from now on, on this PC. */
export async function useLocated(store: Store) {
  const l = store.get().ui.locate; if (!l) return;
  const places = l.located.flatMap((x) => x.places);
  store.ui({ locate: { ...l, busy: true, error: '' } });
  const r = await settled(() => store.services.docs.placeFolders(places));
  if (!r.ok) { const now = store.get().ui.locate; if (now) store.ui({ locate: { ...now, busy: false, error: r.error.message } }); return; }
  store.ui({ locate: null });
  // the data room may have changed since it was read elsewhere: each deal's folders placed now are read again on this PC
  const deals = store.get().deals;
  for (const dealId of new Set(places.map((p) => p.dealId))) {
    const at = new Set(places.filter((p) => p.dealId === dealId).map((p) => p.folder));
    const again = deals[dealId]?.folders.filter((f) => at.has(f.path)) ?? []; if (again.length) void startIndexing(store, dealId, again);
  }
  const now = await lookAgain(store);
  notice(store, now?.missing ?? store.get().ui.missingFolders?.missing ?? 0);
}

/** A row names up to four deals; more than four name three and count the rest (#1403). */
export function dealsNamed(deals: string[]): string {
  if (deals.length <= 4) return deals.join(', ');
  return `${deals.slice(0, 3).join(', ')} and ${deals.length - 3} more`;
}
