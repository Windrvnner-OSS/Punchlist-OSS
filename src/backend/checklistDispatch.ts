import { expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import type { Sent } from './agentKit';
import type { ChecklistAttemptPolicy } from './checklistReadPolicy';
import type { Checked, Seen } from './ownReads';
import { linkComparisonUploadLoss, recordLiveLoss, uploadNotice, type SourceLossLedger } from './checklistLosses';
import { keyOf, preparedPresent, SOURCE_GONE, sourceKey, type Preparation } from './presentSources';

/** #417: A dependent notice points to the failed clean upload without recording a second upload failure. */
function linkDroppedComparisons(preparation: Preparation, ledger: SourceLossLedger): void {
  for (const { dealId, rec, requires } of preparation.sources) {
    if (!requires) continue;
    const key = sourceKey(dealId, rec.docId);
    const clean = sourceKey(dealId, requires.docId);
    if (preparation.missing.has(key) && preparation.excluded?.has(clean)) {
      linkComparisonUploadLoss(ledger, key, requires.dependent, clean);
    }
  }
}

export type ChecklistDispatchSnapshot = {
  current: readonly Sent[];
  carried: ReadonlyMap<string, readonly Sent[]>;
};

/** #417: Keep only sources still shown after effective request confirmation. */
export function checklistDispatchSnapshot(
  items: readonly { id: string }[], current: readonly Sent[],
  carried: ReadonlyMap<string, readonly Sent[]>, preparation: Preparation,
): ChecklistDispatchSnapshot {
  const shown = ({ dealId, rec }: Sent) => preparedPresent(preparation, dealId, rec.docId)
    && !preparation.checklistMissing?.has(sourceKey(dealId, rec.docId));
  return {
    current: current.filter(shown),
    carried: new Map(items.map(({ id }) => [id, (carried.get(id) ?? []).filter(shown)])),
  };
}

export type DispatchChecklistInput = {
  items: ChecklistItem[];
  planned: ReadonlyMap<string, ReadonlySet<string>>;
  using: readonly Sent[];
  carried?: ReadonlyMap<string, readonly Sent[]>;
  preparation: Preparation;
  ledger: SourceLossLedger;
  attempt: ChecklistAttemptPolicy;
  ask: (items: ChecklistItem[], using: readonly Sent[], attempt: ChecklistAttemptPolicy) => Promise<Checked>;
};

function checklistChoices({ items, planned, carried, preparation }: DispatchChecklistInput) {
  return new Map(items.map(({ id }) => [id, new Set(preparation.sources.flatMap((doc) => {
    if (!planned.get(id)?.has(doc.rec.docId) && !carried?.get(id)?.some((source) => keyOf(source) === keyOf(doc))) {
      return [];
    }
    return [keyOf(doc), ...(doc.requires ? [sourceKey(doc.dealId, doc.requires.docId)] : [])];
  }))]));
}

function activeChecklistRow(keys: ReadonlySet<string>, missing: ReadonlyMap<string, string>, preparation: Preparation) {
  return ![...keys].some((key) => missing.has(key)) || [...keys].some((key) => !missing.has(key)
    && !preparation.excluded?.has(key));
}

/** #417: Keep skipped rows in the reply with the same live notices used on the stored line. */
function keepLostRows(
  items: readonly ChecklistItem[], choices: ReadonlyMap<string, ReadonlySet<string>>,
  ledger: SourceLossLedger, missing: ReadonlyMap<string, string>, seen: Checked,
): Checked {
  let out = seen;
  for (const { id } of items) {
    const notices = [...choices.get(id)!].filter((key) => missing.has(key)).flatMap((key) =>
      (ledger.get(key) ?? []).filter((loss) => loss.kind === 'live').map(uploadNotice));
    const reason = [...new Set(notices)].join(' ');
    if (!reason) continue;
    out ??= new Map<string, Seen>();
    out.set(id, { kind: 'weak', away: true, why: reason, reason });
  }
  return out;
}

function rememberDispatchLosses(
  preparation: Preparation, missing: Map<string, string>, owners: ReadonlySet<string>, ledger: SourceLossLedger,
): boolean {
  const before = missing.size;
  for (const [key, reason] of preparation.missing) {
    if (owners.has(key)) recordLiveLoss(ledger, key, reason);
    missing.set(key, reason);
  }
  return missing.size > before;
}

/** #417: Rebuild a checklist ask only after a new chosen source is lost. */
export async function dispatchChecklistRows(input: DispatchChecklistInput): Promise<Checked> {
  const { items, using, preparation, ledger, ask, attempt } = input;
  const missing = new Map<string, string>();
  const choices = checklistChoices(input);
  const owners = new Set([...choices.values()].flatMap((keys) => [...keys]));
  preparation.checklistMissing = missing;
  for (;;) {
    const active = items.filter(({ id }) => activeChecklistRow(choices.get(id)!, missing, preparation));
    const viable = using.filter(({ dealId, rec }) => preparedPresent(preparation, dealId, rec.docId));
    if (!active.length || !viable.length) return keepLostRows(items, choices, ledger, missing, null);
    preparation.isolateOnMissing = owners;
    try {
      const seen = await ask(active, viable, attempt);
      const held = items.filter((item) => !active.includes(item));
      return keepLostRows(held, choices, ledger, missing, seen);
    } catch (error) {
      expected(error, SOURCE_GONE);
      if (!rememberDispatchLosses(preparation, missing, owners, ledger)) throw error;
    } finally {
      linkDroppedComparisons(preparation, ledger);
    }
  }
}
