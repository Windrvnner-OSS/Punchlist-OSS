/**
 * What a deal still owes after its documents were indexed: the key-information lookup and then the first check (#1739).
 * One record a deal, kept on this PC (`local`), so a restart carries it on. A run that found documents writes it
 * (`oweAfterRun`, `oweAfterFirstIndex`); `autoRunTick` pays it. `seq` counts every write, so a payment clears only the
 * record it read: an owe written while it ran stays owed.
 */
import type { Clock, LocalStore } from '../ports';
import { noted, notedFailure } from '../ports/errorNotes';
import { resultError } from '../domain/result';
import type { State } from './state';

export type AutoRunWaiting = 'checklist' | 'documents' | 'quiet' | 'lookup';

export type AutoRunRecord = {
  seq: number;
  /** `now`: a person's command found documents; `quiet`: only the background watch did, so it waits for a quiet poll */
  owed: false | 'now' | 'quiet';
  /** Set while a run was declined with `--auto-run=false`, until a lookup or a check runs: status shows it */
  declinedAt?: string;
  /** The first index was started with `--auto-run=false` (true) or without (false); cleared once its end is saved */
  declineFirstIndex?: boolean;
  /** The last payment failed with this exact text; it is paid again by a host start or a run that finds documents */
  lastError?: string;
  /** The failure is the service being away (unreachable, signed out): each folder-watch round pays it again */
  away?: boolean;
  waiting?: AutoRunWaiting;
};

/** What the record needs from the Store. */
export type AutoRunHost = { services: { local: LocalStore; clock: Clock }; get(): Pick<State, 'deals'> };

/** What one finished run tells: whether it found documents, who started it, and whether that person declined. */
export type RunEnd = { changed: boolean; byCommand: boolean; declined: boolean };

const keyOf = (dealId: string) => `auto-run:${dealId}`;
/** a new owe starts clean: the last payment's failure no longer holds it back */
const noError = { lastError: undefined, away: undefined };
const blank = (): AutoRunRecord => ({ seq: 0, owed: false });

export function readRecord(store: AutoRunHost, dealId: string): AutoRunRecord {
  const value = store.services.local.read(keyOf(dealId));
  return value && typeof value === 'object' ? { ...blank(), ...(value as Partial<AutoRunRecord>) } : blank();
}

/**
 * Change the record in one step: through the port's `update` when it has one, else a read then a write. `seq` counts
 * the write unless `sameSeq` says it only notes something and owes nothing new. A refused write is noted with its exact
 * error: the record stays as it was and the caller goes on.
 */
export function editRecord(
  store: AutoRunHost, dealId: string, change: (record: AutoRunRecord) => AutoRunRecord, sameSeq = false,
): AutoRunRecord {
  const apply = (value: unknown): AutoRunRecord => {
    const before = value && typeof value === 'object' ? { ...blank(), ...(value as Partial<AutoRunRecord>) } : blank();
    return { ...change(before), seq: sameSeq ? before.seq : before.seq + 1 };
  };
  const { local } = store.services;
  if (local.update) {
    const updated = local.update(keyOf(dealId), apply);
    if (updated.ok) return updated.value;
    noted(resultError(updated.error), 'saving the follow-up record');
  }
  const next = apply(local.read(keyOf(dealId)));
  notedFailure(local.write(keyOf(dealId), next), 'saving the follow-up record');
  return next;
}

const nudges = new WeakMap<object, (dealId: string) => void>();

/** Register what is told when a record becomes payable: the host's payment (`autoRunTick`). */
export function onAutoRunOwed(store: AutoRunHost, nudge: (dealId: string) => void): void {
  nudges.set(store, nudge);
}

const nudge = (store: AutoRunHost, dealId: string) => nudges.get(store)?.(dealId);

/** Ask for the deal's payment: a no-op for a deal that owes nothing payable. */
export const payOwed = nudge;

/**
 * A run that was declined with `--auto-run=false` is written when it starts (and when a declined command joins it), so
 * a host that stops before its end is recorded still finds the decline. It owes nothing, so it leaves `seq` alone: a
 * payment running now settles without paying again.
 */
export function recordDecline(store: AutoRunHost, dealId: string): void {
  editRecord(store, dealId, (record) => ({ ...record, declinedAt: store.services.clock.now() }), true);
}

/**
 * A run started: the record says whether it was declined, so the latest run's choice is what a host start finds. An
 * undeclined run replaces the decline of an earlier one and leaves `seq` alone, as `recordDecline` does.
 */
export function recordRunChoice(store: AutoRunHost, dealId: string, declined: boolean): void {
  if (declined) {
    recordDecline(store, dealId);
    return;
  }
  if (readRecord(store, dealId).declinedAt === undefined) return;
  editRecord(store, dealId, (record) => ({ ...record, declinedAt: undefined }), true);
}

/**
 * A ready deal still holds its first index's choice: the index ended and the host stopped before the end was saved.
 * A declined one is recorded as declined, and the choice is dropped so it cannot decline a later run (#1739).
 */
function settleFirstIndexChoice(store: AutoRunHost, dealId: string): void {
  editRecord(store, dealId, (record) => ({
    ...record,
    declinedAt: record.declineFirstIndex ? store.services.clock.now() : record.declinedAt,
    declineFirstIndex: undefined,
  }), true);
}

/**
 * At a host start every ready deal that is not declined owes the follow-up, so a run the app was closed in the middle
 * of is finished (#1739). A quiet owe stays quiet; a lookup that is done and the documents a check covered cost
 * nothing to pay again. A declined run, and a first index switched off, stay off.
 */
export function resumeOwes(store: AutoRunHost): void {
  for (const [dealId, deal] of Object.entries(store.get().deals)) {
    if (deal.stage !== 'ready' || deal.group === 'closed') continue;
    const record = readRecord(store, dealId);
    if (record.declineFirstIndex !== undefined) {
      settleFirstIndexChoice(store, dealId);
      continue;
    }
    if (record.declinedAt !== undefined || record.owed !== false) continue;
    editRecord(store, dealId, (before) => ({ ...before, owed: 'now', ...noError }));
  }
}

/** The decision after one folder look ended: owe a follow-up when it found documents and nobody declined it. */
export function oweAfterRun(store: AutoRunHost, dealId: string, run: RunEnd): void {
  if (!run.changed) return;
  if (run.declined) {
    recordDecline(store, dealId);
    return;
  }
  editRecord(store, dealId, (record) => ({
    ...record, owed: run.byCommand || record.owed === 'now' ? 'now' : 'quiet', declinedAt: undefined, ...noError,
  }));
  nudge(store, dealId);
}

/** A quiet poll found nothing more to index: what the watch found is payable now. */
export function confirmQuiet(store: AutoRunHost, dealId: string): void {
  if (readRecord(store, dealId).owed !== 'quiet') return;
  editRecord(store, dealId, (record) => ({ ...record, owed: 'now' }));
  nudge(store, dealId);
}

/**
 * Every start of a first index says whether it was declined. Two starts that share one run keep the decline: a run
 * still going keeps what was chosen for it.
 */
export function chooseAutoRun(store: AutoRunHost, dealId: string, autoRun: boolean | undefined): void {
  const running = store.get().deals[dealId]?.stage === 'indexing';
  editRecord(store, dealId, (record) => ({
    ...record, declineFirstIndex: autoRun === false || (running && !!record.declineFirstIndex),
  }));
}

/**
 * The first index ended: owe the follow-up unless it was declined. Deciding twice gives the same answer, so a crash or
 * a refused write before `endFirstIndex` is safe to repeat. A first index nobody chose for is on.
 */
export function oweAfterFirstIndex(store: AutoRunHost, dealId: string): void {
  const declined = !!readRecord(store, dealId).declineFirstIndex;
  editRecord(store, dealId, (record) => (declined
    ? { ...record, declinedAt: store.services.clock.now() }
    : { ...record, owed: 'now', declinedAt: undefined, ...noError }));
  if (!declined) nudge(store, dealId);
}

/** The first index's end is on the deal: forget the choice made for it. */
export function endFirstIndex(store: AutoRunHost, dealId: string): void {
  if (readRecord(store, dealId).declineFirstIndex === undefined) return;
  editRecord(store, dealId, (record) => ({ ...record, declineFirstIndex: undefined }));
}

/** A lookup or a check ran: the deal no longer shows as declined. */
export function clearDeclined(store: AutoRunHost, dealId: string): void {
  if (readRecord(store, dealId).declinedAt === undefined) return;
  editRecord(store, dealId, (record) => ({ ...record, declinedAt: undefined }));
}

/** The deals of this PC that owe a follow-up. A record of a deal that is gone is ignored. */
export function owedDeals(store: AutoRunHost): string[] {
  return Object.keys(store.get().deals).filter((dealId) => readRecord(store, dealId).owed !== false);
}

/**
 * A payment ended well: the deal owes nothing more, unless a run wrote the record again while it was paid (`seq`
 * moved), which stays owed. Gives whether the record was settled.
 */
export function settleOwed(store: AutoRunHost, dealId: string, seq: number): boolean {
  let settled = false;
  editRecord(store, dealId, (record) => {
    settled = record.seq === seq;
    return settled
      ? { ...record, owed: false, ...noError, waiting: undefined }
      : record;
  });
  return settled;
}
