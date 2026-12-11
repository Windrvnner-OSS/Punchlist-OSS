import type { DocRecord } from './documents';

export interface EvidenceDocuments {
  all(dealId: string): ReadonlyMap<string, DocRecord>;
  records(dealId: string): DocRecord[];
  goneRecords(dealId: string): DocRecord[];
  onDeal(dealId: string): (doc: DocRecord) => boolean;
  sightedForModel?(dealId: string, docIds: readonly string[]): ReadonlySet<string>;
}

interface EvidenceIds {
  explicit: readonly string[];
  candidates: readonly string[];
}

export type UnresolvedEvidence =
  { docId: string; name: string; kind: 'unknown' | 'departed' } |
  { docId: string; name: string; kind: 'unreadable'; reason: string };

/** #417: A standing sighting is only a ranking filter, never a requirement for explicit evidence. */
export function selectEvidence(docs: EvidenceDocuments, dealId: string, ids: EvidenceIds, room: number) {
  const all = docs.all(dealId);
  const kept = docs.onDeal(dealId);
  const usable = new Map(docs.records(dealId).map((record) => [record.docId, record]));
  const gone = new Set(docs.goneRecords(dealId).map(({ docId }) => docId));
  const explicit = new Set(ids.explicit);
  const records: DocRecord[] = [];
  const unresolved: UnresolvedEvidence[] = [];
  for (const docId of explicit) {
    const record = all.get(docId);
    if (!record?.name) unresolved.push({ docId, name: docId, kind: 'unknown' });
    else if (gone.has(docId) || !kept(record)) unresolved.push({ docId, name: record.name, kind: 'departed' });
    else if (record.readError && !usable.has(docId)) {
      unresolved.push({ docId, name: record.name, kind: 'unreadable', reason: record.readError });
    } else records.push(record);
  }

  const candidates = [...new Set(ids.candidates)].filter((id) => !explicit.has(id) && usable.has(id));
  const available = sightedCandidates(docs, dealId, candidates);
  const filtered = candidates.length - available.length;
  records.push(...available.slice(0, Math.max(0, room - records.length)).map((id) => usable.get(id)!));
  return { records, unresolved, filtered };
}

function sightedCandidates<T>(
  docs: Pick<EvidenceDocuments, 'sightedForModel'>, dealId: string, candidates: T[],
  idOf: (candidate: T) => string = String,
): T[] {
  const sighted = docs.sightedForModel?.(dealId, candidates.map(idOf));
  return sighted ? candidates.filter((candidate) => sighted.has(idOf(candidate))) : candidates;
}

export function rankableEvidence(docs: EvidenceDocuments, dealId: string, candidates: DocRecord[]) {
  const records = sightedCandidates(docs, dealId, candidates, ({ docId }) => docId);
  return { records, filtered: candidates.length - records.length };
}

/** #417: Folder enumeration keeps unreadable members so its read can name them as omissions. */
export function folderEvidenceInventory(docs: EvidenceDocuments, dealId: string) {
  const all = docs.all(dealId);
  const kept = docs.onDeal(dealId);
  const ids = [...all.values()].filter((record) => record.name && kept(record)).map(({ docId }) => docId);
  const selected = selectEvidence(docs, dealId, { explicit: ids, candidates: [] }, 0);
  const unreadable = selected.unresolved.flatMap(({ docId, kind }) => {
    const record = all.get(docId);
    return kind === 'unreadable' && record ? [record] : [];
  });
  return [...selected.records, ...unreadable];
}
