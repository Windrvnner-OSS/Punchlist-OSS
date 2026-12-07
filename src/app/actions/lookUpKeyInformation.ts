import type { z } from 'zod';
import { withoutStopSignal } from '../../backend/signInToken';
import { fail, ok, type Result } from '../../domain/result';
import type { KeyInformationResult } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { ApplyKeyInformation, lookupTarget, RequestKeyInformation } from '../commands/keyInformation';
import { recordFailure } from '../failureLog';
import { clearKeyInformationWriteFailure, keepKeyInformationWriteFailure } from '../keyInformationStatus';
import { settled } from '../settled';
import type { DispatchOptions, Store } from '../store';

type LookupOutcome = KeyInformationResult & { message?: string; undoOpId?: string };
type LookupResult = Result<LookupOutcome>;
type PendingLookup = { latest: Promise<LookupResult>; automatic?: Promise<LookupResult> };
const pending = new WeakMap<Store, Map<string, PendingLookup>>();
const emptyRoom = () => ok({ sent: 0, parties: [], details: '', message: 'No documents to look up' });

async function knownEmpty(store: Store, dealId: string): Promise<boolean> {
  const { docs } = store.services;
  const list = docs.list?.bind(docs);
  if (!list) return false;
  const inventory = await settled(() => list(dealId));
  return inventory.ok && inventory.value.length === 0;
}

async function runLookup(store: Store, dealId: string, automatic: boolean): Promise<LookupResult> {
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  if (await knownEmpty(store, dealId)) return emptyRoom();
  let ended: LookupResult | undefined;
  let writeFailure: { message: string; previousLookupAt: string } | undefined;
  // The manual CLI needs the applied operation's Undo handle and the model reply, including empty reads.
  const onEffect: DispatchOptions['onEffect'] = (input, receipt) => {
    const { outcome, previousLookupAt } = input as z.output<typeof ApplyKeyInformation.input>;
    if (!receipt.ok) {
      writeFailure = { previousLookupAt, message: `Could not save the lookup: ${receipt.error.message}` };
      ended = receipt;
      return;
    }
    if (!outcome.ok) {
      ended = fail({ kind: 'failed', ...outcome.error });
      return;
    }
    if (outcome.value.sent) clearKeyInformationWriteFailure(store.services.local, dealId);
    const { opId } = receipt.value;
    const undoOpId = store.get().ops[opId]?.inverse ? opId : undefined;
    ended = outcome.value.sent
      ? ok({ ...outcome.value, ...(undoOpId ? { undoOpId } : {}) })
      : emptyRoom();
  };
  const started = await store.dispatch(RequestKeyInformation, { dealId, automatic }, {
    onEffect, quiet: true, noRetry: true,
  });
  if (!started.ok) return started;
  await store.settled(started.value.opId);
  if (writeFailure) await recordWriteFailure(store, dealId, writeFailure);
  if (!ended && automatic && store.get().deals[dealId]?.keyInfoAt) {
    return ok({ sent: 0, parties: [], details: '', message: 'Already looked up' });
  }
  return ended ?? fail({ kind: 'failed', message: 'The key information lookup did not finish' });
}

async function recordWriteFailure(
  store: Store, dealId: string, { message, previousLookupAt }: { message: string; previousLookupAt: string },
) {
  const { failures, clock, local } = store.services;
  recordFailure(failures, { at: clock.now(), what: 'key information', id: dealId, cause: message });
  const deal = store.get().deals[dealId];
  const saved = await store.dispatch(ApplyKeyInformation, {
    dealId, previousLookupAt, outcome: { ok: false, error: { message } },
  }, { quiet: true, system: true, noRetry: true });
  if (!saved.ok && deal?.keyInfoAt === previousLookupAt) keepKeyInformationWriteFailure(local, deal, message);
}

function startLookup(store: Store, dealId: string, automatic: boolean): Promise<LookupResult> {
  const running = pending.get(store) ?? new Map<string, PendingLookup>();
  pending.set(store, running);
  const active = running.get(dealId);
  if (automatic && active?.automatic) return active.automatic;
  const run = automatic
    ? () => runAutomaticLookupIfDue(store, dealId)
    : () => runLookup(store, dealId, false);
  const work = active ? active.latest.then(run, run) : run();
  const lookup = work.finally(() => {
    const current = running.get(dealId);
    if (current?.latest === lookup) running.delete(dealId);
    else if (current?.automatic === lookup) delete current.automatic;
  });
  running.set(dealId, { latest: lookup, automatic: automatic ? lookup : active?.automatic });
  return lookup;
}

async function runAutomaticLookupIfDue(store: Store, dealId: string): Promise<LookupResult> {
  // #1739: A successful manual lookup consumes the automatic opportunity, but a failed read does not.
  return automaticKeyInformationDue(store, dealId) && store.get().deals[dealId]?.stage === 'ready'
    ? runLookup(store, dealId, true)
    : ok({ sent: 0, parties: [], details: '' });
}

export function automaticKeyInformationDue(store: Store, dealId: string): boolean {
  const deal = store.get().deals[dealId];
  return !store.quiescing && !!store.services.ai.keyInformation && !!deal && !deal.keyInfoAt;
}

export function startAutomaticKeyInformation(store: Store, dealId: string) {
  if (!automaticKeyInformationDue(store, dealId) || store.get().deals[dealId]?.stage !== 'ready') return;
  // #2009: an automatic lookup starts from a watcher or a look, and outlives any request that happened to run it
  return store.track(withoutStopSignal(() => startLookup(store, dealId, true)));
}

export function pendingKeyInformation(store: Store, dealId: string) {
  return pending.get(store)?.get(dealId)?.automatic;
}

export const LookUpKeyInformation = defineAction({
  name: 'LookUpKeyInformation',
  description: 'Look up the deal’s key information in its indexed documents',
  confirms: false,
  input: lookupTarget,
  run: (store, { dealId }) => startLookup(store, dealId, false),
});
