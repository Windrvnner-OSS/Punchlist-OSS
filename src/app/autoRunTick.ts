/**
 * Pays what a deal owes after its documents were indexed (#1739): the key-information lookup, then the first check of
 * what the new documents could change. Called when a record becomes payable, by each round of the folder watch
 * and when the host starts. It is idempotent: one payment a deal at a time, and a record that owes nothing costs
 * nothing.
 *
 * A step that cannot go on leaves the record as it is and says why in it (`waiting`, `lastError`), so `status` shows
 * what the deal waits for. Every model call already retries quietly (`src/backend/retry.ts`), so a failure that reaches
 * here is kept with its exact error and not asked again by the rounds: a host start or a run that finds documents pays
 * it. A service that is away (unreachable, signed out), a check already running and a wait are paid again each round.
 */
import { noted } from '../ports/errorNotes';
import { failureText, type Failure } from '../domain/result';
import {
  clearDeclined, editRecord, onAutoRunOwed, owedDeals, readRecord, resumeOwes, settleOwed, type AutoRunWaiting,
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
    // a payment that failed, and a run the last host was closed in, are tried again by a new host
    resumeOwes(store);
    queueMicrotask(() => owedDeals(store).forEach((dealId) => { retryFailed(store, dealId); pay(dealId); }));
  };
  const off = store.subscribe(start);
  start(store.get());
  return () => {
    off();
    onAutoRunOwed(store, () => {});
  };
}

/** Why a payment stopped: it waits, it failed (and whether the service is away), or it was refused as busy. */
type Hold = { waiting: AutoRunWaiting } | { error: string; away: boolean } | { busy: true } | { stopped: true };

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
    // a failed payment waits for a trigger that clears its error; an away service is tried again
    if (owed.owed !== 'now' || (owed.lastError && !owed.away)) return;
    // the payer's own bookkeeping comes before the seq it settles against, so it never makes the settle fail
    clearDeclined(store, dealId);
    const record = readRecord(store, dealId);
    const hold = await payOnce(store, dealId);
    // a failure belongs to the owe it was paid for: a run that owed again meanwhile is paid in the next turn
    if (hold && holdRecord(store, dealId, hold, record.seq)) return;
    if (hold) continue;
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
  if (!rows.value.length && !(await hasFindings(store, dealId))) return { waiting: 'checklist' };
  stages(store).set(dealId, 'check');
  // the check outlives the caller's stop; the host's stop ends it (#2009)
  const checked = await store.detached(() => CheckNewDocuments.run(store, { dealId }));
  if (checked.ok) return undefined;
  const { error } = checked;
  return error.kind === 'rejected' && error.reason === 'busy' ? { busy: true } : failedHold(error);
}

/**
 * Whether the deal has findings, which a first pass can check without a checklist. A host start loads deal headers
 * only, so the deal's records are read first (#2449).
 */
async function hasFindings(store: Store, dealId: string): Promise<boolean> {
  const some = () => Object.values(store.get().findings).some((finding) => finding.dealId === dealId);
  if (some()) return true;
  await store.loadDeal(dealId, { gaps: false, recordsOnly: true });
  return some();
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
    return { error: `The lookup read no documents: ${looked.value.message ?? 'nothing was sent'}`, away: false };
  }
  const after = store.get().deals[dealId];
  const kept = after && keyInformationError(local, after);
  return kept ? { error: kept, away: false } : undefined;
}

/** A failure, with its own text; a stop is not one, and an unreachable service or a missing sign-in is not counted. */
function failedHold(failure: Failure): Hold {
  if ((failure.kind === 'unreachable' || failure.kind === 'failed') && failure.reason === 'stopped') {
    return { stopped: true };
  }
  const away = failure.kind === 'unreachable' || (failure.kind === 'rejected' && failure.reason === 'signedOut');
  return { error: failureText(failure), away };
}

/** a new host pays a payment that failed again: its error no longer holds it back */
function retryFailed(store: Store, dealId: string): void {
  if (!readRecord(store, dealId).lastError) return;
  editRecord(store, dealId, (record) => ({ ...record, lastError: undefined, away: undefined }));
}

/** Keep why a payment stopped on the record it was paid for. Gives false when a run owed again meanwhile. */
function holdRecord(store: Store, dealId: string, hold: Hold, seq: number): boolean {
  if ('stopped' in hold || 'busy' in hold || store.quiescing) return true;
  let kept = true;
  editRecord(store, dealId, (record) => {
    kept = record.seq === seq;
    if (!kept) return record;
    if ('waiting' in hold) return { ...record, waiting: hold.waiting, lastError: undefined, away: undefined };
    return { ...record, waiting: undefined, lastError: hold.error, away: hold.away };
  });
  return kept;
}

/**
 * What `status` says about the deal's follow-up: `quiet` (documents found by the watch, paid once a poll finds nothing
 * more), `lookup` or `check` (running now, or next), `failed` (the last payment failed, with its exact error; a host
 * start or a run that finds documents pays it again), `retrying` (the service is away, the rounds try again),
 * `waiting` (for a checklist or for documents) and `declined` (a run asked for no follow-up, until a lookup or a check
 * runs). `null` when the deal owes nothing.
 */
export function autoRunStatus(store: Store, dealId: string) {
  const record = readRecord(store, dealId);
  const base = record.lastError ? { error: record.lastError } : {};
  const running = stages(store).get(dealId);
  if (running) return { state: running, ...base };
  if (record.owed === 'quiet') return { state: 'quiet' as const, ...base };
  if (record.owed === false) {
    return record.declinedAt ? { state: 'declined' as const, declinedAt: record.declinedAt } : null;
  }
  if (record.waiting === 'checklist' || record.waiting === 'documents') {
    return { state: 'waiting' as const, waiting: record.waiting, ...base };
  }
  if (record.lastError) return { state: record.away ? 'retrying' as const : 'failed' as const, ...base };
  const deal = store.get().deals[dealId];
  const lookedUp = !!deal?.keyInfoAt && !keyInformationError(store.services.local, deal);
  return { state: lookedUp ? 'check' as const : 'lookup' as const, ...base };
}
