import type { DocRecord } from './documents';
import type { UnresolvedEvidence } from './evidenceSelection';
import { SOURCE_GONE, sourceKey, type ConfirmPresent, type MissingSource, type Preparation } from './presentSources';
import { unavailableSource } from './presence';

/** #417: A judgment cannot be made while an explicit input is unavailable. */
export function assertEvidenceAvailable(reasons: readonly string[]): void {
  if (reasons.length) {
    throw Object.assign(new Error(`Could not be checked: ${[...new Set(reasons)].join(' ')}`), {
      code: SOURCE_GONE, retryable: false,
    });
  }
}

export function evidenceNotices(
  dealId: string, unresolved: UnresolvedEvidence[], note: MissingSource,
) {
  const held: string[] = [];
  const departed: string[] = [];
  for (const source of unresolved) {
    const reason = source.kind === 'departed' ? `${source.name} left the deal.`
      : source.kind === 'unreadable' ? `${source.name}: ${source.reason}` : unavailableSource(source.name);
    note({ dealId, rec: source }, reason);
    (source.kind === 'departed' ? departed : held).push(reason);
  }
  return { held, departed };
}

export function requireResolvedEvidence(
  dealId: string, unresolved: UnresolvedEvidence[], note: MissingSource, notice?: (departed: string[]) => void,
) {
  const { held, departed } = evidenceNotices(dealId, unresolved, note);
  notice?.(departed);
  assertEvidenceAvailable(held);
  return departed;
}

export async function requirePresentEvidence(
  confirm: ConfirmPresent | undefined, dealId: string, ids: string[], note: MissingSource,
  describe: (id: string, reason: string) => string = (_id, reason) => reason,
): Promise<void> {
  if (!confirm || !ids.length) return;
  const { missing } = await confirm(dealId, ids);
  const reasons = missing.map((source) => {
    const reason = describe(source.docId, source.reason);
    note({ dealId, rec: source }, reason);
    return reason;
  });
  assertEvidenceAvailable(reasons);
}

type SourceDocument = { dealId: string; rec: Pick<DocRecord, 'docId' | 'name'> };

export function requireDispatchedEvidence(
  required: ReadonlySet<string>, planned: SourceDocument[], sent: SourceDocument[], preparation: Preparation,
): void {
  const sentIds = new Set(sent.map(({ rec }) => rec.docId));
  assertEvidenceAvailable(planned.flatMap(({ dealId, rec }) => {
    if (!required.has(rec.docId)) return [];
    const missing = preparation.missing.get(sourceKey(dealId, rec.docId));
    if (missing) return [missing];
    return sentIds.has(rec.docId) ? [] : [unavailableSource(rec.name)];
  }));
}

export function requirePreparedEvidence(preparation: Preparation, required: ReadonlySet<string>) {
  preparation.required = new Set(preparation.sources.flatMap(({ dealId, rec }) =>
    required.has(rec.docId) ? [sourceKey(dealId, rec.docId)] : []));
}

/** #417: A pooled check can retry independent items, but cannot keep a reply on a partial explicit set. */
export function heldChecklistSources(
  items: readonly { id: string }[], expected: SourceDocument[], sent: SourceDocument[], preparation: Preparation,
  explicit: boolean,
) {
  if (!explicit && sent.length) return undefined;
  const present = new Set(sent.map(({ rec }) => rec.docId));
  const omitted = expected.filter(({ dealId, rec }) =>
    !present.has(rec.docId) && !preparation.excluded?.has(sourceKey(dealId, rec.docId)));
  if (!omitted.length) return undefined;
  const reasons = omitted.map(({ dealId, rec }) =>
    preparation.missing.get(sourceKey(dealId, rec.docId)) ?? unavailableSource(rec.name));
  const reason = [...new Set(reasons)].join(' ');
  const reply = { kind: 'weak' as const, away: true as const, why: reason, reason };
  const held = new Map(items.map(({ id }) => [id, reply]));
  return Object.assign(held, { away: omitted.map(({ rec }) => rec.docId), docs: [...present] });
}
