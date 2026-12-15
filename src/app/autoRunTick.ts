/**
 * Pays what a deal owes after its documents were indexed (#1739): the key-information lookup, then the first check of
 * what the new documents could change. Called when a record becomes payable, by each round of the folder watch
 * and when the host starts. It is idempotent: one payment a deal at a time, and a record that owes nothing costs
 * nothing.
 *
 * A step that cannot go on leaves the record as it is and says why in it (`waiting`, `lastError`), so `status` shows
 * what the deal waits for and the next call tries again. Failures count as attempts, up to `limits.aiRetries` more
 * after the first, except a service that cannot be reached, a sign-in that is missing and a check already running.
 */
import { noted } from '../ports/errorNotes';
import { control } from '../control';
import { failureText, type Failure } from '../domain/result';
import {
  clearDeclined, editRecord, onAutoRunOwed, owedDeals, readRecord, resumeLooks, settleOwed, type AutoRunWaiting,
} from './autoRun';
import { CheckNewDocuments } from './actions/checkNewDocuments';
import { knownEmpty, startLookup } from './actions/lookUpKeyInformation';
import { readChecklistRows } from './actions/checklistStanding';
import { keyInformationError } from './keyInformationStatus';
import type { Store } from './store';
import { storeMap } from './storeMap';

/**
 * Pay a deal's follow-up whenever its record becomes payable, and for every deal that owes one once the host is ready
 * (a payment the last host did not finish); gives the way to stop.
 */
export function watchAutoRun(store: Store): () => void {
  const pay = (dealId: string) => { void autoRunTick(store, dealId); };
  onAutoRunOwed(store, pay);
  let started = false;
  const start = (state: { boot: { stage: string } }) => {
    if (started || state.boot.stage !== 'ready') return;
    started = true;
    // a payment that rested is tried again by a new host
    resumeLooks(store);
    queueMicrotask(() => owedDeals(store).forEach((dealId) => { restAgain(store, dealId); pay(dealId); }));
  };
  const off = store.subscribe(start);
  start(store.get());
  return () => {
    off();
    onAutoRunOwed(store, () => {});
  };
}

/** Why a payment stopped before it ended: it waits, it failed (and whether that counts), or it was refused as busy. */
type Hold = { waiting: AutoRunWaiting } | { error: string; counts: boolean } | { busy: true } | { stopped: true };

const paying = storeMap<Promise<void>>();
/** which step of a payment is running now, for `status` */
const stages = storeMap<'lookup' | 'check'>();

export function autoRunTick(store: Store, dealId: string): Promise<void> {
  const running = paying(store);
  const had = running.get(dealId);
  if (had) return had;
  const work = store.track(payUntilSettled(store, dealId)
    .catch((error) => noted(error, 'paying the follow-up after indexing'))
    .finally(() => {
      running.delete(dealId);
      stages(store).delete(dealId);
    }));
  running.set(dealId, work);
  return work;
}

/** One payment; a run that wrote the record again meanwhile owes again, and is paid right after. */
async function payUntilSettled(store: Store, dealId: string): Promise<void> {
  for (;;) {
    const deal = store.get().deals[dealId];
    if (store.quiescing || !deal || deal.stage !== 'ready' || deal.group === 'closed') return;
    const owed = readRecord(store, dealId);
    if (owed.owed !== 'now' || owed.attempts > control.limits.aiRetries) return;
    // the payer's own bookkeeping comes before the seq it settles against, so it never makes the settle fail
    clearDeclined(store, dealId);
    const record = readRecord(store, dealId);
    const hold = await payOnce(store, dealId);
    if (hold) return holdRecord(store, dealId, hold);
    if (settleOwed(store, dealId, record.seq)) return;
  }
}

/** The lookup when the deal has none that settled, then the check; the first thing in the way is handed back. */
async function payOnce(store: Store, dealId: string): Promise<Hold | undefined> {
  stages(store).set(dealId, 'lookup');
  const looked = await lookupStep(store, dealId);
  if (looked) return looked;
  const rows = await readChecklistRows(store, dealId);
  if (!rows.ok) return failedHold(rows.error);
  const findings = Object.values(store.get().findings).some((finding) => finding.dealId === dealId);
  if (!rows.value.length && !findings) return { waiting: 'checklist' };
  stages(store).set(dealId, 'check');
  // the check outlives the caller's stop; the host's stop ends it (#2009)
  const checked = await store.detached(() => CheckNewDocuments.run(store, { dealId }));
  if (checked.ok) return undefined;
  const { error } = checked;
  return error.kind === 'rejected' && error.reason === 'busy' ? { busy: true } : failedHold(error);
}

async function lookupStep(store: Store, dealId: string): Promise<Hold | undefined> {
  const deal = store.get().deals[dealId];
  if (!deal) return { stopped: true };
  const { local } = store.services;
  if (deal.keyInfoAt && !keyInformationError(local, deal)) return undefined;
  if (await knownEmpty(store, dealId)) return { waiting: 'documents' };
  const looked = await store.detached(() => startLookup(store, dealId, true));
  if (!looked.ok) return failedHold(looked.error);
  if (looked.value.alreadyDone) return undefined;
  if (looked.value.sent === 0) {
    return { error: `The lookup read no documents: ${looked.value.message ?? 'nothing was sent'}`, counts: true };
  }
  const after = store.get().deals[dealId];
  const kept = after && keyInformationError(local, after);
  return kept ? { error: kept, counts: true } : undefined;
}

/** A failure, with its own text; a stop is not one, and an unreachable service or a missing sign-in is not counted. */
function failedHold(failure: Failure): Hold {
  if ((failure.kind === 'unreachable' || failure.kind === 'failed') && failure.reason === 'stopped') {
    return { stopped: true };
  }
  const away = failure.kind === 'unreachable' || (failure.kind === 'rejected' && failure.reason === 'signedOut');
  return { error: failureText(failure), counts: !away };
}

/** a new host starts the attempts over, so a deal that rested is paid again */
function restAgain(store: Store, dealId: string): void {
  if (readRecord(store, dealId).attempts === 0) return;
  editRecord(store, dealId, (record) => ({ ...record, attempts: 0 }));
}

function holdRecord(store: Store, dealId: string, hold: Hold): void {
  if ('stopped' in hold || 'busy' in hold || store.quiescing) return;
  if ('waiting' in hold) {
    editRecord(store, dealId, (record) => ({ ...record, waiting: hold.waiting, lastError: undefined }));
    return;
  }
  editRecord(store, dealId, (record) => ({
    ...record, waiting: undefined, lastError: hold.error, attempts: record.attempts + (hold.counts ? 1 : 0),
  }));
}

/**
 * What `status` says about the deal's follow-up: `quiet` (documents found by the watch, paid once a poll finds nothing
 * more), `lookup` or `check` (running now, or next), `retrying` (the last try failed, with its exact error), `resting`
 * (the retries are used up), `waiting` (for a checklist or for documents) and `declined` (a run asked for no follow-up,
 * until a lookup or a check runs). `null` when the deal owes nothing.
 */
export function autoRunStatus(store: Store, dealId: string) {
  const record = readRecord(store, dealId);
  const base = { attempts: record.attempts, ...(record.lastError ? { error: record.lastError } : {}) };
  const running = stages(store).get(dealId);
  if (running) return { state: running, ...base };
  if (record.owed === 'quiet') return { state: 'quiet' as const, ...base };
  if (record.owed === false) {
    return record.declinedAt ? { state: 'declined' as const, declinedAt: record.declinedAt } : null;
  }
  if (record.attempts > control.limits.aiRetries) return { state: 'resting' as const, ...base };
  if (record.waiting === 'checklist' || record.waiting === 'documents') {
    return { state: 'waiting' as const, waiting: record.waiting, ...base };
  }
  if (record.lastError) return { state: 'retrying' as const, ...base };
  const deal = store.get().deals[dealId];
  const lookedUp = !!deal?.keyInfoAt && !keyInformationError(store.services.local, deal);
  return { state: lookedUp ? 'check' as const : 'lookup' as const, ...base };
}
