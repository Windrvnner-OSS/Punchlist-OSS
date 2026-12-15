/**
 * Documents that arrive in a data room after its deal was indexed. The folders of every deal this PC has indexed
 * are listed again now and then (timings.folderCheck), when a deal is opened, and before a check of everything; a folder
 * whose listing changed since it was read is indexed again (`docs.freshen`). The run decides what is new, changed or gone,
 * and its end starts the first pass, which looks at what the new documents could change (decisions: New documents).
 *
 * Nothing is shown while it runs: the deal stays ready, and when the run ends its counts are written to the deal, as a
 * first indexing's are. A folder that cannot be reached is skipped, and the next look tries again.
 */
import { indexRunEnded } from '../ports/indexProgress';
import type { Store } from './store';
import { RecordIndexingProgress } from './commands/deals';
import { withProgress } from './indexing';
import { lookAgain } from './relink';
import { confirmQuiet, endLooking, markLooking, oweAfterRun, payOwed } from './autoRun';
import { control } from '../control';
import { handledFiles, type Folder } from '../domain/model';
import { ok, type Failure } from '../domain/result';
import { settled } from './settled';
import { storeMap } from './storeMap';

/** how often to look; a copy tests may shorten */
export const FOLDER_CHECK = {
  every: control.timings.folderCheck, poll: 600, /** how long a check waits for new documents to be read */ checkWait: control.timings.checkFolderWait,
  /** A run without progress is no longer followed for this look. */
  stuck: control.timings.folderWatchStuck,
};

/**
 * How a look ended. `same`: the service said nothing changed. `finished`: a run ended and its counts were recorded.
 * `deferred`: counts were recorded and changing files wait for the next look.
 * `stopped`: the data room stopped answering. `gaveUp`: the run was stuck or too many consecutive polls failed.
 * `notLooked`: the deal is not ready, the service cannot look, or its folders are unknown on this PC.
 * `failed`: the service failed or threw, with its own text.
 */
type Outcome = 'same' | 'finished' | 'deferred' | 'stopped' | 'gaveUp' | 'notLooked' | { failed: Failure };
type FolderLookOutcome = Outcome | { ended: 'stopped' | 'gaveUp'; failed: Failure };

/**
 * Who a look is for (#1739): `byCommand` a person's command (it owes its follow-up at once), `declined` that command
 * asked for no follow-up, `byCheck` a check of everything, which covers the documents itself.
 */
export type LookFor = { byCommand?: boolean; declined?: boolean; byCheck?: boolean };
interface Look { listed: Promise<void>; done: Promise<FolderLookOutcome>; for: LookFor }
const looks = storeMap<Look>();

/** A caller that joins a look adds what it is for: a command's decline and a check's cover stay for the whole look. */
function joinLook(look: Look, joiner: LookFor) {
  if (joiner.byCommand) look.for = { ...look.for, byCommand: true, declined: !!look.for.declined || !!joiner.declined };
  if (joiner.byCheck) look.for = { ...look.for, byCheck: true };
}

/**
 * Look at a deal's folders again and, when that starts a run, follow it to its end and write the new counts to the
 * deal. Returns the outcome when there is nothing more to wait for. One look a deal at a time: a second
 * call joins the first.
 */
export function freshen(store: Store, dealId: string, whom: LookFor = {}): Promise<FolderLookOutcome> {
  return begin(store, dealId, whom).done;
}

/** the same look, resolving with how it ended */
export async function freshenOutcome(store: Store, dealId: string, whom: LookFor = {}): Promise<Outcome> {
  const outcome = await begin(store, dealId, whom).done;
  return typeof outcome === 'object' && 'ended' in outcome ? outcome.ended : outcome;
}

/** the same look, resolving once the folders have been listed: the run it starts, if any, is followed on its own */
const listed = (store: Store, dealId: string) => begin(store, dealId, {}).listed;

function begin(store: Store, dealId: string, whom: LookFor): Look {
  const map = looks(store);
  const had = map.get(dealId);
  if (had) {
    joinLook(had, whom);
    return had;
  }
  let onListed = () => {};
  const lst = new Promise<void>((r) => { onListed = r; });
  const l: Look = { listed: lst, done: Promise.resolve('notLooked'), for: { ...whom } };
  // #2009: callers join this look: it never takes the stop of the caller that started it, only the host's
  l.done = store.track(settled(() => store.detached(async () => ok(await look(store, dealId, l, onListed))))
    .then((result): FolderLookOutcome => result.ok ? result.value : { failed: result.error })
    .finally(() => {
      onListed();
      map.delete(dealId);
    }));
  map.set(dealId, l);
  return l;
}

async function look(
  store: Store,
  dealId: string,
  whom: Look,
  onListed: () => void,
): Promise<FolderLookOutcome> {
  const docs = store.services.docs;
  const d0 = store.get().deals[dealId];
  // a folder said to have no files on this PC may have its files again, a network drive connected late:
  // what the Overview says is looked at again
  if (d0 && store.get().activity.missingFolders?.empty?.some((f) => f.dealId === dealId)) await lookAgain(store);
  // a deal still being indexed is followed by watchIndexing
  if (store.quiescing || !docs.freshen || !d0 || d0.stage !== 'ready') return 'notLooked';
  const freshenRun = docs.freshen;
  const r = await settled(() => freshenRun(dealId));
  onListed();
  if (!r.ok) return { failed: r.error };
  if (r.value === 'unknown') return 'notLooked';
  // `same` is followed as a run is: the first poll that is done sets the counts a look before could not write
  const followed = await followRun(store, dealId, whom, r.value === 'running');
  return r.value === 'same' && followed === 'finished' ? 'same' : followed;
}

/**
 * A run followed until it ends. Whatever the look found, the deal's counts are then set to what this PC has indexed,
 * so counts a look before could not write (it gave up, or the write was refused) are put right by the next one.
 */
async function followRun(
  store: Store, dealId: string, whom: Look, startedRun: boolean,
): Promise<FolderLookOutcome> {
  const docs = store.services.docs;
  markRunStart(store, dealId, whom, startedRun);
  const progress = { last: -1, since: store.now() };
  let failures = 0;
  for (;;) {
    const d = store.get().deals[dealId];
    if (store.quiescing || !d || d.stage !== 'ready') return 'notLooked';
    const p = await settled(() => docs.poll(dealId));
    if (!p.ok) {
      if (++failures >= control.limits.folderWatchFailedPolls) return { ended: 'gaveUp', failed: p.error };
      await store.wait(FOLDER_CHECK.poll);
      continue;
    }
    failures = 0;
    // the data room stopped answering: the next look reads it again
    if (p.value.stopped) return stoppedLook(p.value.why);
    if (indexRunEnded(p.value)) return finished(store, dealId, p.value, { whom, startedRun });
    if (isStuck(progress, p.value.folders, store.now())) return 'gaveUp';
    await store.wait(FOLDER_CHECK.poll);
  }
}

/** A run this look started is marked, so a host that stops before its end is recorded still owes it (#1739). */
function markRunStart(store: Store, dealId: string, whom: Look, startedRun: boolean) {
  const { byCommand, declined, byCheck } = whom.for;
  if (!startedRun) return;
  // a check covers what the run finds, so only another look is marked as owing it
  if (!(byCheck && !byCommand)) markLooking(store, dealId, !!declined);
}

/** the data room stopped answering: with its own words when it gave any */
function stoppedLook(why: string | undefined): FolderLookOutcome {
  return why ? { ended: 'stopped', failed: { kind: 'failed', message: why } } : 'stopped';
}

/** the end of a run: finished once its counts are on the deal, else the refusal of their write */
async function finished(
  store: Store, dealId: string, p: { folders: Folder[]; log: string[]; deferred?: boolean },
  run: { whom: Look; startedRun: boolean },
): Promise<Outcome> {
  const recorded = await record(store, dealId, p);
  if (recorded.refusal) return { failed: recorded.refusal };
  if (recorded.ready) oweFollowUp(store, dealId, run, !recorded.same);
  return p.deferred ? 'deferred' : 'finished';
}

/**
 * What a look that ended owes (#1739): a follow-up when it found documents, unless a check made it, since the check
 * covers them. A look that started no run and changed nothing is a quiet one, and what the watch found before is then
 * settled.
 */
function oweFollowUp(store: Store, dealId: string, run: { whom: Look; startedRun: boolean }, countsChanged: boolean) {
  const { byCommand, declined, byCheck } = run.whom.for;
  if (byCheck && !byCommand) return endLooking(store, dealId);
  const changed = countsChanged || run.startedRun;
  oweAfterRun(store, dealId, { changed, byCommand: !!byCommand, declined: !!declined });
  if (!run.startedRun && !countsChanged && !byCommand) confirmQuiet(store, dealId);
}

/** whether the number of indexed files has stayed the same for longer than `FOLDER_CHECK.stuck` */
function isStuck(progress: { last: number; since: number }, folders: Folder[], now: number): boolean {
  const got = folders.reduce((a, f) => a + handledFiles(f), 0);
  if (got !== progress.last) {
    progress.last = got;
    progress.since = now;
    return false;
  }
  return now - progress.since > FOLDER_CHECK.stuck;
}

/**
 * the counts of a finished run, written to the deal only when they differ, so a look that changed nothing adds no
 * change of its own; gives the last refusal when every try was refused, whether the counts were the same as the
 * deal's, and whether the deal was still ready to write them
 */
async function record(
  store: Store,
  dealId: string,
  p: { folders: Folder[]; log: string[] },
): Promise<{ refusal?: Failure; same: boolean; ready: boolean }> {
  let refusal: Failure | undefined;
  let same = true;
  for (let tries = 0; tries < control.limits.recordTries; tries++) {
    const d = store.get().deals[dealId];
    // a folder added meanwhile is being indexed: watchIndexing writes the deal
    if (!d || d.stage !== 'ready') return { same, ready: false };
    const folders = withProgress(d.folders, p.folders);
    same = folders.every((f, i) => f.files === d.folders[i].files && f.size === d.folders[i].size
      && f.indexed === d.folders[i].indexed && f.unread === d.folders[i].unread);
    const written = await recordLook(store, dealId, folders, p.log.length ? p.log : d.log, same);
    refusal = written.ok ? undefined : written.error;
    if (written.ok) break;
    if (store.quiescing) break;
    await store.wait(control.timings.recordWait);
    if (store.quiescing) break;
  }
  if (!store.quiescing) store.track(store.refreshProgress(dealId));
  return { refusal, same, ready: true };
}

async function recordLook(
  store: Store, dealId: string, folders: Folder[], log: string[], same: boolean,
): Promise<{ ok: true } | { ok: false; error: Failure | undefined }> {
  if (!same) {
    const result = await store.dispatch(RecordIndexingProgress, { dealId, folders, log, done: true }, { quiet: true });
    if (!result.ok) return { ok: false, error: result.error };
  }
  return { ok: true };
}

/** Once ready, list the folders of non-closed deals periodically, one deal at a time. */
export function watchFolders(store: Store): () => void {
  let started = false;
  let stopped = false;
  let cancel = () => {};
  const round = async () => {
    for (const deal of Object.values(store.get().deals)) {
      if (stopped || store.quiescing) return;
      if (deal.group === 'closed') continue;
      await listed(store, deal.id);
      // #1739: what the deal owes is asked for again each round, which retries a payment that stopped; not awaited
      payOwed(store, deal.id);
    }
    if (!stopped) cancel = store.after(FOLDER_CHECK.every, round);
  };
  const start = () => {
    if (started || stopped) return;
    started = true;
    off();
    cancel = store.after(FOLDER_CHECK.every, round);
  };
  const off = store.subscribe((state) => {
    if (state.boot.stage === 'ready' && !started) queueMicrotask(start);
  });
  if (store.get().boot.stage === 'ready') start();
  return () => {
    stopped = true;
    off();
    cancel();
  };
}
