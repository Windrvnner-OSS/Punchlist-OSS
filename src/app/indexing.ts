/**
 * Orchestration for indexing: start the document service on a deal's folders and follow its progress.
 * While indexing is under way the progress is only shown (state.indexing); nothing is written. The deal
 * record is written once, through a command, when indexing finishes. Stops when the deal disappears.
 */
import { noted } from '../ports/errorNotes';
import { indexRunEnded } from '../ports/indexProgress';
import { indexGeneration, startCommittedIndexing } from './indexStarts';
import { storeMap } from './storeMap';
import { noticeEffect } from './noticeIntents';
import { settled } from './settled';
import type { Plan } from './command';
import type { Store } from './store';
import type { Result } from '../domain/result';
import { RecordIndexingProgress } from './commands/deals';
import { chooseAutoRun, endFirstIndex, oweAfterFirstIndex, payOwed } from './autoRun';
import { windowsPath } from '../domain/sheets';
import { handledFiles, type Deal, type Folder } from '../domain/model';
import type { State } from './state';
import { control } from '../control';

type IndexingWatch = { run: Promise<void> };
type Watchers = { active: Map<string, IndexingWatch>; wakers: Map<string, () => void> };
const watching = new WeakMap<Store, Watchers>();

function watchers(store: Store): Watchers {
  const current = watching.get(store);
  if (current) return current;
  const state: Watchers = { active: new Map(), wakers: new Map() };
  watching.set(store, state);
  return state;
}

/**
 * The deal's own folders with the backend's counts laid over them. The deal owns which folders it has and what
 * they are called; the backend owns how far each has got. A folder the deal does not have is ignored.
 */
export function withProgress(own: Folder[], polled: Folder[]): Folder[] {
  const by = new Map(polled.map((f) => [f.path, f]));
  return own.map((f) => {
    const p = by.get(f.path);
    if (!p) return f;
    return { ...f, files: p.files, size: p.size, indexed: p.indexed, unread: p.unread, reviewed: p.reviewed };
  });
}
/** A deal's folders as they stand now: with live progress while indexing is under way. */
export const liveFolders = (s: { indexing: Record<string, { folders: Folder[] }> }, d: { id: string; folders: Folder[] }): Folder[] =>
  s.indexing[d.id] ? withProgress(d.folders, s.indexing[d.id].folders) : d.folders;

export function folderIndexCounts(folders: Pick<Folder, 'files' | 'indexed' | 'unread'>[]) {
  return {
    files: folders.reduce((sum, folder) => sum + folder.files, 0),
    indexed: folders.reduce((sum, folder) => sum + folder.indexed, 0),
    // #428: files tried and not readable are shown beside the indexed ones, never counted in them
    unread: folders.reduce((sum, folder) => sum + (folder.unread ?? 0), 0),
  };
}

type Why = 'away' | 'retry';
const waiting = (store: Store, dealId: string, why: Why | null) => {
  if ((store.get().activity.indexWaiting[dealId] ?? null) === why) return;
  store.activity(({ indexWaiting }) => {
    const next = { ...indexWaiting };
    if (why) next[dealId] = why;
    else delete next[dealId];
    return { indexWaiting: next };
  });
};
const said = (store: Store, dealId: string, why: string | null) => {
  if ((store.get().activity.indexWhy[dealId] ?? null) === why) return;
  store.activity(({ indexWhy }) => {
    const next = { ...indexWhy };
    if (why) next[dealId] = why;
    else delete next[dealId];
    return { indexWhy: next };
  });
};
/** How long to wait between indexing polls: a run going, a run ended, a failed poll; a copy tests may shorten. */
export const INDEX_POLL = { running: 600, ended: 2000, failed: 2000 };
/** How long to wait before trying again: indexRetryFirst in the control file, then twice as long each time, up to indexRetryMax. */
export const RETRY = { first: control.timings.indexRetryFirst, max: control.timings.indexRetryMax };   // a copy tests may shorten
export const retryWait = (n: number) => Math.min(RETRY.max, RETRY.first * 2 ** Math.min(n, 20));
/** a wait between tries ends early when a person starts indexing themselves */
async function sleep(store: Store, dealId: string, ms: number) {
  const { wakers } = watchers(store);
  await store.wait(ms, (wake) => { wakers.set(dealId, wake); });
  wakers.delete(dealId);
}
// only a folder that cannot be opened is the data room; an unreachable service is not, so it is not worded as one
const away = (kind: string) => kind === 'notFound';
/** the "Couldn't start indexing" notice showing for each deal, so a second failure replaces it rather than adding another */
const noticesOf = storeMap<number>();
const stalled = (store: Store, dealId: string, on: boolean) => store.activity(({ indexStalled }) => ({
  indexStalled: on ? [...new Set([...indexStalled, dealId])] : indexStalled.filter((id) => id !== dealId),
}));

/** The folders a committed plan asks this PC to index, with the plan's choice of the follow-up (#1739) */
export function indexPlannedFolders(store: Store, plan: Pick<Plan, 'dealId' | 'indexFolders' | 'autoRun'>) {
  const { dealId, indexFolders, autoRun } = plan;
  if (dealId && indexFolders?.length) indexCommittedFolders(store, dealId, indexFolders, autoRun);
}

/** A re-added folder can return to its old row, so select the committed paths by identity. */
export function indexCommittedFolders(store: Store, dealId: string, paths: string[], autoRun?: boolean) {
  const deal = store.get().deals[dealId];
  if (!deal) return;
  const folders = new Map(deal.folders.map((folder) => [windowsPath(folder.path), folder]));
  const requested = paths.flatMap((path) => {
    const folder = folders.get(windowsPath(path));
    return folder ? [folder] : [];
  });
  // #2009: an index run outlives the request that committed the folders; the host's drain waits for its start
  if (!requested.length) return;
  chooseAutoRun(store, dealId, autoRun);
  void store.track(store.detached(() => startIndexing(store, dealId, requested)));
}

/**
 * Start indexing the folders and follow it. A refused start is put on the deal (stalled, waiting, and tried again by
 * itself), and is handed back so the caller can say so. `undefined` when the deal has gone.
 */
export async function beginIndexing(
  store: Store,
  dealId: string,
  folders: Folder[],
  live: () => boolean = () => true,
): Promise<Result<void> | undefined> {
  return startCommittedIndexing(store, dealId, folders, async (committed) => {
    stalled(store, dealId, false);
    const result = await settled(() => store.services.docs.index(dealId, committed));
    if (!store.get().deals[dealId]) return undefined;
    if (!result.ok) {
      const why: Why = away(result.error.kind) ? 'away' : 'retry';
      stalled(store, dealId, true);
      waiting(store, dealId, why);
      void watchIndexing(store, dealId, { wanted: committed, why });
      return { ...result };
    }
    watchers(store).wakers.get(dealId)?.();
    void watchIndexing(store, dealId);
    return result;
  }, live);
}

const announcedStarts = new WeakSet<Result<void>>();

export async function startIndexing(store: Store, dealId: string, folders: Folder[], live?: () => boolean) {
  const r = await beginIndexing(store, dealId, folders, live);
  if (!r || r.ok || announcedStarts.has(r)) return r;
  announcedStarts.add(r);
  // one notice a deal, however often it is pressed; "Retry now", since the app is already retrying by itself
  const notices = noticesOf(store);
  const was = notices.get(dealId);
  if (was !== undefined) store.dismissToast(was);
  notices.set(dealId, store.toast('Couldn’t start indexing', 'warn',
    noticeEffect(store, 'Retry Now', 'local', () => startIndexing(store, dealId, folders, live))));
  return r;
}

/** The folders that have not finished, or all of the deal's folders when each has. */
export function foldersToResume(store: Store, deal: Deal): Folder[] {
  const left = liveFolders(store.get(), deal).filter((f) => handledFiles(f) < f.files);
  return left.length ? left : deal.folders;
}

/**
 * Follow a deal's indexing until it finishes.
 *
 * Indexing is something a person asked for, so when it is found not running and not finished (the app was closed part-way,
 * the run broke, or the start was refused) the app starts it again without being asked, and keeps trying: at once the
 * first time, then after 5 seconds, then twice as long each time up to 15 minutes. The waits start short again whenever a
 * run got further than the one before. Nothing is announced; the deal's pages say where indexing stopped, that it will be
 * tried again, and offer to try now.
 *
 * A start that is refused because a folder cannot be opened is "not yet" (the PC may still be
 * connecting): the backend refuses it before doing anything, and the pages say indexing will resume when the data room can
 * be reached.
 *
 * Two cases are left to a person. A deal the backend on this PC knows nothing about (it was being indexed on another PC, or
 * never started here) is not started from here: the page offers to start it. `wanted` lifts that for the session in which a
 * person asked for these folders and the start was refused.
 */
export function watchIndexing(store: Store, dealId: string, opts: { wanted?: Folder[]; why?: Why } = {}) {
  return indexingWatch(store, dealId, opts).run;
}

function indexingWatch(store: Store, dealId: string, opts: IndexingOptions): IndexingWatch {
  const { active } = watchers(store);
  const before = active.get(dealId);
  if (before) return before;
  // #2009: the watcher is shared and long-lived: it never takes its starter's stop, only the host's
  const run = store.track(store.detached(() => followIndexing(store, dealId, opts))
    .finally(() => active.delete(dealId))
    .catch((error) => noted(error, 'following document indexing')));
  const watch = { run };
  active.set(dealId, watch);
  return watch;
}

/** Commit the finished run's counts before refreshing the page's review progress. */
async function recordFinishedIndexing(store: Store, deal: Deal, polled: Folder[], log: string[]) {
  const dealId = deal.id;
  const folders = withProgress(deal.folders, polled);
  // #1739: decided before the end is saved, so a crash in between decides again the same way
  const firstIndex = deal.stage === 'indexing';
  if (firstIndex) oweAfterFirstIndex(store, dealId);
  const result = await store.dispatch(RecordIndexingProgress, { dealId, folders, log, done: true }, { quiet: true });
  if (!result.ok) return false;
  if (firstIndex) endFirstIndex(store, dealId);
  store.setIndexing(dealId, undefined);
  // the deal is ready now: what the end owes can be paid
  if (firstIndex) payOwed(store, dealId);
  if (!store.quiescing) store.track(store.refreshProgress(dealId));
  return true;
}

type IndexingRetry = { tries: number; lastGot: number; waitFirst: boolean; why: Why };
type IndexingOptions = { wanted?: Folder[]; why?: Why };

async function retryStoppedIndexing(
  store: Store, deal: Deal, poll: { folders: Folder[]; why?: string }, options: IndexingOptions, retry: IndexingRetry,
  current: () => boolean,
) {
  const dealId = deal.id;
  const unknown = !poll.folders.length;
  // A run that finished elsewhere keeps its recorded progress.
  if (deal.stage !== 'indexing') return false;
  if (unknown && !options.wanted) {
    stalled(store, dealId, true);
    return false;
  }
  if (!unknown) store.setIndexing(dealId, { folders: poll.folders, log: deal.log });
  said(store, dealId, poll.why ?? null);
  const got = poll.folders.reduce((total, folder) => total + handledFiles(folder), 0);
  if (retry.lastGot >= 0 && got > retry.lastGot) retry.tries = 0;
  retry.lastGot = got;
  if (retry.waitFirst) {
    retry.waitFirst = false;
    stalled(store, dealId, true);
    waiting(store, dealId, retry.why);
    await sleep(store, dealId, retryWait(retry.tries++));
    return true;
  }
  const left = liveFolders(store.get(), deal).filter((folder) => handledFiles(folder) < folder.files);
  const folders = unknown ? options.wanted! : left.length ? left : deal.folders;
  const started = await startCommittedIndexing(store, dealId, folders,
    (committed) => settled(() => store.services.docs.index(dealId, committed)),
    () => current() && !store.quiescing && store.get().deals[dealId]?.stage === 'indexing');
  if (!started) return true;
  retry.waitFirst = true;
  retry.why = !started.ok && away(started.error.kind) ? 'away' : 'retry';
  if (started.ok) {
    waiting(store, dealId, null);
    stalled(store, dealId, false);
  }
  return true;
}

async function pollIndexing(store: Store, dealId: string, options: IndexingOptions, retry: IndexingRetry) {
  const generation = indexGeneration(store, dealId);
  const current = () => indexGeneration(store, dealId) === generation;
  const result = await settled(() => store.services.docs.poll(dealId));
  const deal = store.get().deals[dealId];
  if (!deal) return false;
  const ended = result.ok && indexRunEnded(result.value);
  // #1739: Record completed progress that the original backend already returned.
  if (store.quiescing && !(ended && result.value.folders.length)) return false;
  if (!result.ok) {
    await store.wait(INDEX_POLL.failed);
    return true;
  }
  if (!result.value.folders.length || result.value.stopped) {
    return !current() || retryStoppedIndexing(store, deal, result.value, options, retry, current);
  }
  return publishIndexingProgress(store, deal, result.value, ended);
}

async function publishIndexingProgress(
  store: Store, deal: Deal, progress: { folders: Folder[]; log: string[] }, ended: boolean,
) {
  const { folders } = progress;
  waiting(store, deal.id, null);
  said(store, deal.id, null);
  const log = progress.log.length ? progress.log : deal.log;
  store.setIndexing(deal.id, { folders, log });
  if (ended && await recordFinishedIndexing(store, deal, folders, log)) return false;
  await store.wait(ended ? INDEX_POLL.ended : INDEX_POLL.running);
  return true;
}

async function followIndexing(store: Store, dealId: string, options: IndexingOptions) {
  const { wakers } = watchers(store);
  const retry = { tries: 0, lastGot: -1, waitFirst: !!options.wanted, why: options.why ?? 'retry' };
  try {
    while (!store.quiescing && store.get().deals[dealId]) {
      if (!await pollIndexing(store, dealId, options, retry)) return;
    }
  } finally {
    wakers.delete(dealId);
    waiting(store, dealId, null);
    said(store, dealId, null);
  }
}

function wakeRemovedFolders(before: State['deals'], current: State['deals'], wakers: Map<string, () => void>) {
  for (const [id, deal] of Object.entries(current)) {
    if (before[id] && deal.folders.length < before[id].folders.length && wakers.has(id)) {
      queueMicrotask(() => wakers.get(id)?.());
    }
  }
}

/**
 * A deal that goes (deleted here or on another PC), or whose indexing finishes (here or on another PC), is let go of at once:
 * nothing about its indexing is kept for the pages.
 * A wait between tries that is in hand runs out by itself and the loop then ends, having started nothing.
 * Call once, after start-up; returns the function that stops it.
 */
export function followDeals(store: Store): () => void {
  let had = store.get().deals;
  const { wakers } = watchers(store);
  const letGo = (id: string) => {
    if (store.get().deals[id]?.stage === 'indexing') return;          // it came back, or is being indexed again
    waiting(store, id, null); said(store, id, null); stalled(store, id, false);
    if (store.get().indexing[id]) store.setIndexing(id, undefined);
  };
  return store.subscribe((s) => {
    if (s.deals === had) return;
    const before = had; had = s.deals;
    // nothing is changed from inside the notification itself: that would reach the other listeners out of order
    for (const id of Object.keys(before)) if (!s.deals[id]) queueMicrotask(() => letGo(id));
    // a deal whose indexing finished, here or on another PC (whose record arrives as a change), is let go of the same way:
    // what this PC had shown of its own run is not shown over the finished deal
    for (const [id, d] of Object.entries(s.deals)) if (before[id]?.stage === 'indexing' && d.stage !== 'indexing') queueMicrotask(() => letGo(id));
    // a folder taken off a deal waiting to try its indexing again may have been what held it back: it looks at once
    wakeRemovedFolders(before, s.deals, wakers);
  });
}

/**
 * What the app does about indexing as it opens: once the store has started, follow the deals (followDeals) and watch every
 * deal whose indexing had not finished, so it picks up where it stopped. Indexing starts no lookup and no check.
 * The first start can fail (the backend cannot be reached, or another fault) and a later one succeed, through Retry
 * or the store's own retries;
 * whichever start succeeds runs this, once. Call once, before `store.boot()`; returns the function that stops it.
 */
export function pickUpIndexing(store: Store): () => void {
  let started = false; let stopDeals = () => {};
  const start = () => {
    if (started) return; started = true; off();
    stopDeals = followDeals(store);
    for (const deal of Object.values(store.get().deals)) {
      if (deal.stage === 'indexing') void watchIndexing(store, deal.id);
    }
  };
  // started after the notification that the store is ready, not from inside it (see followDeals)
  const off = store.subscribe((s) => { if (s.boot.stage === 'ready' && !started) queueMicrotask(start); });
  if (store.get().boot.stage === 'ready') start();
  return () => { started = true; off(); stopDeals(); };
}
