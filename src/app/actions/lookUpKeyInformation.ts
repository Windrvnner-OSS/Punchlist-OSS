import type { z } from 'zod';
import { fail, ok, type Failure, type Result, failureText } from '../../domain/result';
import type { KeyInformationResult } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { ApplyKeyInformation, lookupTarget, RequestKeyInformation } from '../commands/keyInformation';
import { clearDeclined } from '../autoRun';
import { recordFailure } from '../failureLog';
import {
  clearKeyInformationWriteFailure, keepKeyInformationWriteFailure, keyInformationError,
} from '../keyInformationStatus';
import { settled } from '../settled';
import type { DispatchOptions, Store } from '../store';
import { storeMap } from '../storeMap';

type LookupOutcome = KeyInformationResult & { message?: string; undoOpId?: string; alreadyDone?: true };
type LookupResult = Result<LookupOutcome>;
const pending = storeMap<Promise<LookupResult>>();
const emptyRoom = () => ok({
  sent: 0, parties: [], changes: [], notes: [], message: 'No documents to look up',
});

/** whether the data room is known to hold no documents */
export async function knownEmpty(store: Store, dealId: string): Promise<boolean> {
  const { docs } = store.services;
  const list = docs.list?.bind(docs);
  if (!list) return false;
  const inventory = await settled(() => list(dealId));
  return inventory.ok && inventory.value.length === 0;
}

/** the deal's lookup is saved and holds no error: another lookup that finished first settled it */
function lookupSettled(store: Store, dealId: string): boolean {
  const deal = store.get().deals[dealId];
  return !!deal?.keyInfoAt && !keyInformationError(store.services.local, deal);
}

async function runLookup(store: Store, dealId: string, onlyIfUnsettled: boolean): Promise<LookupResult> {
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  if (onlyIfUnsettled && lookupSettled(store, dealId)) {
    return ok({ sent: 0, parties: [], changes: [], notes: [], alreadyDone: true });
  }
  if (await knownEmpty(store, dealId)) return emptyRoom();
  clearDeclined(store, dealId);
  let ended: LookupResult | undefined;
  let writeFailure: { message: string; previousLookupAt: string } | undefined;
  // The manual CLI needs the applied operation's Undo handle and the model reply, including empty reads.
  const onEffect: DispatchOptions['onEffect'] = (input, receipt) => {
    const { outcome, previousLookupAt } = input as z.output<typeof ApplyKeyInformation.input>;
    if (!receipt.ok) {
      writeFailure = { previousLookupAt, message: `Could not save the lookup: ${failureText(receipt.error)}` };
      ended = receipt;
      return;
    }
    const { opId } = receipt.value;
    const undoOpId = store.get().ops[opId]?.inverse ? opId : undefined;
    if (!outcome.ok) {
      ended = failedLookup(outcome.error, undoOpId);
      return;
    }
    if (outcome.value.sent) clearKeyInformationWriteFailure(store.services.local, dealId);
    ended = outcome.value.sent
      ? ok({ ...outcome.value, ...(undoOpId ? { undoOpId } : {}) })
      : emptyRoom();
  };
  const started = await store.dispatch(RequestKeyInformation, { dealId }, {
    onEffect, quiet: true, noRetry: true,
  });
  if (!started.ok) return started;
  await store.settled(started.value.opId);
  if (writeFailure) await recordWriteFailure(store, dealId, writeFailure);
  return ended ?? fail({ kind: 'failed', message: 'The key information lookup did not finish' });
}

function failedLookup(
  { agentMemory, ...error }: Extract<z.output<typeof ApplyKeyInformation.input>['outcome'], { ok: false }>['error'],
  undoOpId: string | undefined,
): LookupResult {
  const memoryTopics = agentMemory?.memory?.map(({ topic }) => topic);
  const memoryNotes = agentMemory?.memoryNotes;
  // The effect's input is not re-parsed, so the failure keeps its own kind and reason, which the auto-run reads.
  const failure = { ...error, kind: error.kind ?? 'failed' } as Failure;
  if (!agentMemory) {
    const message = error.reason === 'stopped' ? error.message : failureText(error);
    return fail({ ...failure, message });
  }
  return fail({ ...failure, memoryNote: { memoryTopics, memoryNotes, undoOpId } });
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

/**
 * Lookups for one deal run one after another. The automatic one passes `onlyIfUnsettled`: when a lookup it waited
 * behind settled the deal, it pays for no second read.
 */
export function startLookup(store: Store, dealId: string, onlyIfUnsettled = false): Promise<LookupResult> {
  const running = pending(store);
  const active = running.get(dealId);
  const run = () => runLookup(store, dealId, onlyIfUnsettled);
  const work = active ? active.then(run, run) : run();
  const lookup = work.finally(() => {
    if (running.get(dealId) === lookup) running.delete(dealId);
  });
  running.set(dealId, lookup);
  return lookup;
}

export const LookUpKeyInformation = defineAction({
  name: 'LookUpKeyInformation',
  description: 'Look up the deal’s key information in its indexed documents',
  confirms: false,
  input: lookupTarget,
  run: (store, { dealId }) => startLookup(store, dealId),
});
