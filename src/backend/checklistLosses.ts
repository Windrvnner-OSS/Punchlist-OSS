import { causeOf } from './aiFailure';
import { sourceKey } from './presentSources';
/** #417: Keep the original tagged upload failure under the document's deal-scoped identity. */
type SourceLoss = { kind: 'upload'; name: string; reason: unknown };
export type SourceLossLedger = Map<string, SourceLoss[]>;

export function recordUploadLoss(ledger: SourceLossLedger, key: string, loss: SourceLoss): void {
  const previous = ledger.get(key) ?? [];
  if (previous.some(({ reason }) => reason === loss.reason)) return;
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
  return [...ids].flatMap((id) => losses?.get(sourceKey(dealId, id))?.map(uploadNotice) ?? []);
}

export function uploadNotice({ name, reason }: SourceLoss): string {
  return `${name}: ${causeOf(reason)}`;
}
