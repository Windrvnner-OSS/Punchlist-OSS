import type { Batch } from './agentBatches';
import type { Sent } from './agentKit';
import { causeOf } from './aiFailure';
import { sourceKey } from './presence';
import type { Preparation } from './presentSources';

/** #417: Preserve confirmed preparation omissions through subsequent presence checks. */
export function recordUnavailableChecklistPreparation(
  requested: readonly Sent[], prepared: readonly Sent[], preparation: Preparation,
  confirmedWhy: (source: Sent) => string | undefined,
): void {
  const keyOf = ({ dealId, rec }: Sent) => sourceKey(dealId, rec.docId);
  const ready = new Set(prepared.map(keyOf));
  const unavailable = new Map(preparation.unavailableAtPreparation);
  for (const source of requested) {
    const key = keyOf(source);
    if (ready.has(key) || preparation.missing.has(key) || preparation.excluded?.has(key)) continue;
    const reason = confirmedWhy(source);
    if (reason === undefined) continue;
    preparation.missing.set(key, reason);
    unavailable.set(key, reason);
  }
  if (unavailable.size) preparation.unavailableAtPreparation = unavailable;
}

/** #417: Keep the original tagged upload failure under the document's deal-scoped identity. */
type UploadLoss = { kind: 'upload'; name: string; reason: unknown };
export type SourceLoss = UploadLoss | { kind: 'live'; reason: string };
type ComparisonLink = { name: string; clean: string };
const comparisonLinks = Symbol('comparison upload links');
const noOversizedErrors: ReadonlySet<Error> = new Set();
const oversizedUnits = Symbol('oversized comparison units');
const selectedSources = Symbol('complete selected document keys by row');
const rowSources = Symbol('planned or sent document keys by row');
const cachedRefusals = Symbol('model unit refusals');
export type UnitRefusals = Map<string, Map<string, Error>>;
export type SourceLossLedger = Map<string, SourceLoss[]> & {
  [comparisonLinks]?: Map<string, ComparisonLink>;
  [oversizedUnits]?: Map<string, Set<Error>>;
  [selectedSources]?: Map<string, Set<string>>;
  [rowSources]?: Map<string, Set<string>>;
  [cachedRefusals]?: UnitRefusals;
};

export function unitRefusals(ledger: SourceLossLedger): UnitRefusals {
  return ledger[cachedRefusals] ??= new Map();
}

export function orderedUnitKey(records: Batch['recs']): string {
  return JSON.stringify(records.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)));
}

export function linkComparisonUploadLoss(
  ledger: SourceLossLedger, key: string, name: string, clean: string,
): void {
  (ledger[comparisonLinks] ??= new Map()).set(key, { name, clean });
}

function addToSet<Key, Value>(sets: Map<Key, Set<Value>>, key: Key, value: Value): void {
  const values = sets.get(key) ?? new Set<Value>();
  values.add(value);
  sets.set(key, values);
}

export function recordSelectedChecklistIds(
  ledger: SourceLossLedger, dealId: string, itemId: string, ids: readonly string[],
): void {
  const selected = ledger[selectedSources] ??= new Map();
  for (const id of ids) addToSet(selected, itemId, sourceKey(dealId, id));
}

export function selectedChecklistIds(ledger: SourceLossLedger, dealId: string, itemId: string): ReadonlySet<string> {
  const prefix = sourceKey(dealId, '');
  const keys = ledger[selectedSources]?.get(itemId) ?? [];
  return new Set([...keys].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)));
}

export function unreadSelectedChecklistLosses(
  ledger: SourceLossLedger, dealId: string, itemId: string, named: readonly string[],
  read?: ReadonlySet<string>, departed?: ReadonlySet<string>,
) {
  const selected = selectedChecklistIds(ledger, dealId, itemId);
  return new Set(named.filter((docId) => {
    if (!selected.has(docId) || read?.has(docId) || departed?.has(docId)) return false;
    const key = sourceKey(dealId, docId);
    return ledger.has(key) || !!linkedChecklistLoss(ledger, key)?.losses.length
      || oversizedChecklistErrors(ledger, key).size > 0;
  }));
}

export function recordChecklistSelectionLoss(
  ledger: SourceLossLedger, dealId: string, docId: string, reason: string,
): void {
  recordLiveLoss(ledger, sourceKey(dealId, docId), reason);
}

/** #417: Attribute the unit to its request, not to the companion clean draft. */
export function recordOversizedUnit(unit: Batch, error: Error, ledger: SourceLossLedger): void {
  const { dealId, rec } = unit.recs.at(-1)!;
  addToSet(ledger[oversizedUnits] ??= new Map(), sourceKey(dealId, rec.docId), error);
}

export function oversizedChecklistErrors(ledger: SourceLossLedger, key: string): ReadonlySet<Error> {
  return ledger[oversizedUnits]?.get(key) ?? noOversizedErrors;
}

export function recordRowSources(ledger: SourceLossLedger, records: Batch['recs'], rows: readonly { id: string }[]) {
  const byRow = ledger[rowSources] ??= new Map();
  for (const { dealId, rec } of records) {
    const key = sourceKey(dealId, rec.docId);
    for (const { id } of rows) addToSet(byRow, id, key);
  }
}

/** #417: Standard notices belong to selection owners, not incidental pooled recipients. */
export function oversizedNotices(
  losses: SourceLossLedger, dealId: string, itemId: string,
  read?: ReadonlySet<string>, standardSelection?: true,
) {
  const keys = standardSelection
    ? new Set([...selectedChecklistIds(losses, dealId, itemId)].map((id) => sourceKey(dealId, id)))
    : new Set(losses[rowSources]?.get(itemId));
  for (const id of read ?? []) keys.delete(sourceKey(dealId, id));
  return [...new Set([...keys].flatMap((key) => [...oversizedChecklistErrors(losses, key)]))].map(causeOf);
}

export function recordUploadLoss(ledger: SourceLossLedger, key: string, loss: UploadLoss): void {
  const previous = ledger.get(key) ?? [];
  ledger.set(key, [...previous, loss]);
}

export function recordLiveLoss(ledger: SourceLossLedger, key: string, reason: string): void {
  const previous = ledger.get(key) ?? [];
  if (previous.some((loss) => loss.kind === 'live' && loss.reason === reason)) return;
  ledger.set(key, [...previous, { kind: 'live', reason }]);
}

export type ExcludedSources = {
  get(key: string): readonly UploadLoss[] | undefined;
  has(key: string): boolean;
  keys(): Iterable<string>;
  including(keys: string[]): ExcludedSources;
};

export function excludedSources(ledger: SourceLossLedger, keys: string[]): ExcludedSources {
  const selected = new Set(keys);
  const get = (key: string) => {
    const uploads = selected.has(key) ? ledger.get(key)?.filter((loss) => loss.kind === 'upload') : undefined;
    return uploads?.length ? uploads : undefined;
  };
  return {
    get,
    has: (key) => !!get(key),
    keys: () => [...selected].filter(get),
    including: (more) => excludedSources(ledger, [...selected, ...more]),
  };
}

function linkedChecklistLoss(ledger: SourceLossLedger, key: string) {
  const link = ledger[comparisonLinks]?.get(key);
  if (!link) return;
  return { name: link.name, losses: ledger.get(link.clean) ?? [] };
}

export function uploadNotices(losses: SourceLossLedger | undefined, dealId: string, ids: ReadonlySet<string>) {
  if (!losses) return [];
  return [...ids].flatMap((id) => {
    const key = sourceKey(dealId, id);
    const linked = linkedChecklistLoss(losses, key);
    const direct = losses.get(key)?.map(uploadNotice) ?? [];
    const dependent = linked?.losses.map((clean) => `${linked.name}: ${uploadNotice(clean)}`);
    return [...direct, ...(dependent ?? [])];
  });
}

export function uploadNotice(loss: SourceLoss): string {
  return loss.kind === 'live' ? loss.reason : `${loss.name}: ${causeOf(loss.reason)}`;
}
