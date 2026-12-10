import { causeOf } from './aiFailure';
import { sourceKey } from './presence';
/** #417: Keep the original tagged upload failure under the document's deal-scoped identity. */
export type SourceLoss = { kind: 'upload'; name: string; reason: unknown };
type ComparisonLink = { name: string; clean: string };
const comparisonLinks = Symbol('comparison upload links');
export type SourceLossLedger = Map<string, SourceLoss[]> & {
  [comparisonLinks]?: Map<string, ComparisonLink>;
};

export function linkComparisonUploadLoss(
  ledger: SourceLossLedger, key: string, name: string, clean: string,
): void {
  (ledger[comparisonLinks] ??= new Map()).set(key, { name, clean });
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
