import type { Batch } from './agentBatches';
import { causeOf } from './aiFailure';
import { sourceKey } from './presence';
/** #417: Keep the original tagged upload failure under the document's deal-scoped identity. */
export type SourceLoss = { kind: 'upload'; name: string; reason: unknown };
type ComparisonLink = { name: string; clean: string };
const comparisonLinks = Symbol('comparison upload links');
const oversizedUnits = Symbol('oversized comparison units');
const sentSources = Symbol('sent document keys by row');
const cachedRefusals = Symbol('model unit refusals');
export type UnitRefusals = Map<string, Map<string, Error>>;
export type SourceLossLedger = Map<string, SourceLoss[]> & {
  [comparisonLinks]?: Map<string, ComparisonLink>;
  [oversizedUnits]?: Map<string, Set<Error>>;
  [sentSources]?: Map<string, Set<string>>;
  [cachedRefusals]?: UnitRefusals;
};

export function unitRefusals(ledger: SourceLossLedger | undefined): UnitRefusals {
  return ledger ? (ledger[cachedRefusals] ??= new Map()) : new Map();
}

export function orderedUnitKey(records: Batch['recs']): string {
  return JSON.stringify(records.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)));
}

export function linkComparisonUploadLoss(
  ledger: SourceLossLedger, key: string, name: string, clean: string,
): void {
  (ledger[comparisonLinks] ??= new Map()).set(key, { name, clean });
}

/** #417: Attribute the unit to its request, not to the companion clean draft. */
export function recordOversizedUnit(unit: Batch, error: Error, ledger: SourceLossLedger): void {
  const { dealId, rec } = unit.recs.at(-1)!;
  const byRequest = ledger[oversizedUnits] ??= new Map();
  const key = sourceKey(dealId, rec.docId);
  const failures = byRequest.get(key) ?? new Set<Error>();
  failures.add(error);
  byRequest.set(key, failures);
}

/** #417: A split can stop sending a row before the oversized request is isolated. */
export function recordSentSources(ledger: SourceLossLedger, batch: Batch, rows: readonly { id: string }[]): void {
  const byRow = ledger[sentSources] ??= new Map();
  const keys = batch.recs.map(({ dealId, rec }) => sourceKey(dealId, rec.docId));
  for (const { id } of rows) {
    const sent = byRow.get(id) ?? new Set<string>();
    for (const key of keys) sent.add(key);
    byRow.set(id, sent);
  }
}

/** #417: A row sees refusals for its planned or sent documents unless it actually read them. */
export function oversizedNotices(
  losses: SourceLossLedger | undefined, dealId: string, planned: ReadonlySet<string>, itemId: string,
  read?: ReadonlySet<string>,
) {
  const refused = losses?.[oversizedUnits];
  if (!refused) return [];
  const keys = new Set(losses[sentSources]?.get(itemId));
  for (const id of planned) keys.add(sourceKey(dealId, id));
  for (const id of read ?? []) keys.delete(sourceKey(dealId, id));
  return [...new Set([...keys].flatMap((key) => [...refused.get(key) ?? []]))].map(causeOf);
}

export function recordUploadLoss(ledger: SourceLossLedger, key: string, loss: SourceLoss): void {
  const previous = ledger.get(key) ?? [];
  ledger.set(key, [...previous, loss]);
}

export type ExcludedSources = {
  get(key: string): readonly SourceLoss[] | undefined;
  has(key: string): boolean;
  keys(): Iterable<string>;
  including(keys: string[]): ExcludedSources;
};

export function excludedSources(ledger: SourceLossLedger, keys: string[]): ExcludedSources {
  const selected = new Set(keys);
  return {
    get: (key) => selected.has(key) ? ledger.get(key) : undefined,
    has: (key) => selected.has(key) && ledger.has(key),
    keys: () => [...selected].filter((key) => ledger.has(key)),
    including: (more) => excludedSources(ledger, [...selected, ...more]),
  };
}

export function uploadNotices(losses: SourceLossLedger | undefined, dealId: string, ids: ReadonlySet<string>) {
  if (!losses) return [];
  return [...ids].flatMap((id) => {
    const key = sourceKey(dealId, id);
    const linked = losses[comparisonLinks]?.get(key);
    const direct = losses.get(key)?.map(uploadNotice) ?? [];
    const dependent = linked && losses.get(linked.clean)?.map((clean) => `${linked.name}: ${uploadNotice(clean)}`);
    return [...direct, ...(dependent ?? [])];
  });
}

export function uploadNotice({ name, reason }: SourceLoss): string {
  return `${name}: ${causeOf(reason)}`;
}
