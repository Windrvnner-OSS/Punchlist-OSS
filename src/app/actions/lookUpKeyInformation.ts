import type { z } from 'zod';
import { fail, ok, type Result, failureText } from '../../domain/result';
import type { KeyInformationResult } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { ApplyKeyInformation, lookupTarget, RequestKeyInformation } from '../commands/keyInformation';
import { recordFailure } from '../failureLog';
import { clearKeyInformationWriteFailure, keepKeyInformationWriteFailure } from '../keyInformationStatus';
import { settled } from '../settled';
import type { DispatchOptions, Store } from '../store';
import { storeMap } from '../storeMap';

type LookupOutcome = KeyInformationResult & { message?: string; undoOpId?: string };
type LookupResult = Result<LookupOutcome>;
const pending = storeMap<Promise<LookupResult>>();
const emptyRoom = () => ok({
  sent: 0, parties: [], changes: [], notes: [], message: 'No documents to look up',
});

async function knownEmpty(store: Store, dealId: string): Promise<boolean> {
  const { docs } = store.services;
  const list = docs.list?.bind(docs);
  if (!list) return false;
  const inventory = await settled(() => list(dealId));
  return inventory.ok && inventory.value.length === 0;
}

async function runLookup(store: Store, dealId: string): Promise<LookupResult> {
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  if (await knownEmpty(store, dealId)) return emptyRoom();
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
  if (!agentMemory) {
    const message = error.reason === 'stopped' ? error.message : failureText(error);
    return fail({ kind: 'failed', ...error, message });
  }
  return fail({ kind: 'failed', ...error, memoryNote: { memoryTopics, memoryNotes, undoOpId } });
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

/** Lookups for one deal run one after another. */
function startLookup(store: Store, dealId: string): Promise<LookupResult> {
  const running = pending(store);
  const active = running.get(dealId);
  const run = () => runLookup(store, dealId);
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
