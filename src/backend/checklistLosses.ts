/** #417: Keep the original tagged upload failure under the document's deal-scoped identity. */
type SourceLoss = { kind: 'upload'; name: string; reason: unknown };
export type SourceLossLedger = Map<string, SourceLoss[]>;

export function recordUploadLoss(ledger: SourceLossLedger, key: string, loss: SourceLoss): void {
  const previous = ledger.get(key) ?? [];
  if (previous.some(({ reason }) => reason === loss.reason)) return;
  ledger.set(key, [...previous, loss]);
}

export type ExcludedSources = Pick<ReadonlyMap<string, readonly SourceLoss[]>, 'get' | 'has' | 'keys'>;

export function excludedSources(ledger: SourceLossLedger, keys: string[]): ExcludedSources {
  const selected = new Set(keys.filter((key) => ledger.has(key)));
  return {
    get: (key) => selected.has(key) ? ledger.get(key) : undefined,
    has: (key) => selected.has(key),
    keys: () => selected.keys(),
  };
}
